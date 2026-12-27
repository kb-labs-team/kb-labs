import { useEffect, useMemo, useState } from 'react';
import {
  UIButton,
  UICard,
  UIEmptyState,
  UIModal,
  UISelect,
  UISpin,
  UITag,
  UIText,
  UITypographyText,
} from '@kb-labs/sdk/studio';
import { useWorkflowStudioI18n } from '../../i18n/messages';
import { toSafeArtifactHref } from './LinkViewer';
import styles from './GalleryViewer.module.css';

const ALLOWED_GALLERY_MIMES = new Set(['image/png', 'image/webp']);
const MAX_GALLERY_IMAGE_BYTES = 20 * 1024 * 1024;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const FILTER_ALL_VALUE = '__all__';

export interface GalleryArtifactItem {
  artifactId: string;
  mime: string;
  sizeBytes?: number;
  sha256?: string;
  theme?: string;
  locale?: string;
  viewport?: string;
  state?: string;
  alt?: string;
  url?: string;
}

export interface GalleryArtifactPayload {
  items: GalleryArtifactItem[];
  projectId?: string;
  runId?: string;
}

export interface GalleryViewerProps {
  data: unknown;
  label?: string;
  projectId?: string;
  runId?: string;
}

interface NormalizedGalleryData {
  items: GalleryArtifactItem[];
  projectId?: string;
  runId?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeMime(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase().split(';')[0] ?? '' : '';
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function parseGalleryItem(raw: unknown): GalleryArtifactItem | null {
  if (!isRecord(raw)) {
    return null;
  }
  const artifactId = optionalString(raw.artifactId);
  const mime = normalizeMime(raw.mime);
  if (!artifactId || !ALLOWED_GALLERY_MIMES.has(mime)) {
    return null;
  }
  const url = optionalString(raw.url);
  if (url && !toSafeArtifactHref(url)) {
    return null;
  }
  const sizeBytes =
    typeof raw.sizeBytes === 'number' && Number.isFinite(raw.sizeBytes) && raw.sizeBytes >= 0
      ? raw.sizeBytes
      : undefined;
  const sha256Raw = optionalString(raw.sha256);
  const sha256 = sha256Raw && SHA256_HEX_RE.test(sha256Raw) ? sha256Raw.toLowerCase() : undefined;
  return {
    artifactId,
    mime,
    sizeBytes,
    sha256,
    theme: optionalString(raw.theme),
    locale: optionalString(raw.locale),
    viewport: optionalString(raw.viewport),
    state: optionalString(raw.state),
    alt: optionalString(raw.alt),
    url,
  };
}

export function normalizeGalleryData(
  data: unknown,
  fallbackProjectId?: string,
  fallbackRunId?: string,
): NormalizedGalleryData {
  if (Array.isArray(data)) {
    return {
      items: data.map(parseGalleryItem).filter((item): item is GalleryArtifactItem => item !== null),
      projectId: optionalString(fallbackProjectId),
      runId: optionalString(fallbackRunId),
    };
  }
  if (isRecord(data) && Array.isArray(data.items)) {
    return {
      items: data.items.map(parseGalleryItem).filter((item): item is GalleryArtifactItem => item !== null),
      projectId: optionalString(data.projectId) ?? optionalString(fallbackProjectId),
      runId: optionalString(data.runId) ?? optionalString(fallbackRunId),
    };
  }
  return {
    items: [],
    projectId: optionalString(fallbackProjectId),
    runId: optionalString(fallbackRunId),
  };
}

function isSameOriginUrl(rawUrl: string): boolean {
  if (typeof window === 'undefined') {
    return rawUrl.startsWith('/') && !rawUrl.startsWith('//');
  }
  try {
    return new URL(rawUrl, window.location.origin).origin === window.location.origin;
  } catch {
    return false;
  }
}

export function resolveGalleryArtifactUrl(
  item: GalleryArtifactItem,
  _projectId?: string,
  _runId?: string,
): string | null {
  if (!item.url) {
    return null;
  }
  const safe = toSafeArtifactHref(item.url);
  if (!safe || !isSameOriginUrl(safe)) {
    return null;
  }
  return safe;
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function collectDistinct(items: GalleryArtifactItem[], key: 'theme' | 'locale' | 'viewport'): string[] {
  const values = new Set<string>();
  for (const item of items) {
    const val = item[key];
    if (val) {
      values.add(val);
    }
  }
  return [...values].sort();
}

interface GalleryImageState {
  status: 'loading' | 'ready' | 'error';
  objectUrl?: string;
}

function useGalleryImage(url: string | null, expectedMime?: string): GalleryImageState {
  const [state, setState] = useState<GalleryImageState>(() =>
    url ? { status: 'loading' } : { status: 'error' },
  );

  useEffect(() => {
    if (!url || !isSameOriginUrl(url)) {
      setState({ status: 'error' });
      return;
    }

    let cancelled = false;
    let activeObjectUrl: string | undefined;
    const controller = new AbortController();
    setState({ status: 'loading' });

    fetch(url, {
      method: 'GET',
      credentials: 'same-origin',
      redirect: 'error',
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const contentType = normalizeMime(res.headers.get('content-type'));
        if (!ALLOWED_GALLERY_MIMES.has(contentType)) {
          throw new Error(`Disallowed media type: ${contentType || 'unknown'}`);
        }
        if (expectedMime && contentType !== normalizeMime(expectedMime)) {
          throw new Error(`Mismatched media type: ${contentType}`);
        }
        const contentLengthHeader = res.headers.get('content-length');
        if (contentLengthHeader !== null) {
          const declaredBytes = Number(contentLengthHeader);
          if (Number.isFinite(declaredBytes) && declaredBytes > MAX_GALLERY_IMAGE_BYTES) {
            throw new Error('Artifact image exceeds maximum size');
          }
        }
        const blob = await res.blob();
        if (blob.size > MAX_GALLERY_IMAGE_BYTES) {
          throw new Error('Artifact image exceeds maximum size');
        }
        if (cancelled) {
          return;
        }
        activeObjectUrl = URL.createObjectURL(blob);
        setState({ status: 'ready', objectUrl: activeObjectUrl });
      })
      .catch(() => {
        if (!cancelled) {
          setState({ status: 'error' });
        }
      });

    return () => {
      cancelled = true;
      controller.abort();
      if (activeObjectUrl) {
        URL.revokeObjectURL(activeObjectUrl);
      }
    };
  }, [url, expectedMime]);

  return state;
}

function GalleryCard({
  item,
  resolvedUrl,
  onSelect,
}: {
  item: GalleryArtifactItem;
  resolvedUrl: string | null;
  onSelect: (item: GalleryArtifactItem, objectUrl?: string) => void;
}) {
  const { t } = useWorkflowStudioI18n();
  const imageState = useGalleryImage(resolvedUrl, item.mime);
  const altText = item.alt ?? item.state ?? item.artifactId;
  const openLabel = t('workflow.artifacts.gallery.preview', undefined, 'Preview');

  return (
    <UICard size="sm" className={styles.card}>
      <div className={styles.frame}>
        {imageState.status === 'loading' && <UISpin size="small" />}
        {imageState.status === 'error' && (
          <UIText size="xs" color="tertiary">
            {t('workflow.artifacts.gallery.imageUnavailable', undefined, 'Image unavailable')}
          </UIText>
        )}
        {imageState.status === 'ready' && imageState.objectUrl && (
          <img src={imageState.objectUrl} alt={altText} className={styles.image} />
        )}
      </div>
      <div className={styles.metaRow}>
        {item.theme && <UITag>{item.theme}</UITag>}
        {item.locale && <UITag>{item.locale}</UITag>}
        {item.viewport && <UITag>{item.viewport}</UITag>}
        {item.state && <UITag>{item.state}</UITag>}
      </div>
      <div className={styles.cardFooter}>
        <UITypographyText className={`typo-caption text-secondary ${styles.caption}`} title={altText}>
          {altText}
        </UITypographyText>
        <UIButton
          size="small"
          variant="text"
          disabled={imageState.status !== 'ready' || !imageState.objectUrl}
          onClick={() => onSelect(item, imageState.objectUrl)}
        >
          {openLabel}
        </UIButton>
      </div>
    </UICard>
  );
}

export function GalleryViewer({ data, label, projectId, runId }: GalleryViewerProps) {
  const { t } = useWorkflowStudioI18n();
  const normalized = useMemo(
    () => normalizeGalleryData(data, projectId, runId),
    [data, projectId, runId],
  );
  const [themeFilter, setThemeFilter] = useState<string>(FILTER_ALL_VALUE);
  const [localeFilter, setLocaleFilter] = useState<string>(FILTER_ALL_VALUE);
  const [viewportFilter, setViewportFilter] = useState<string>(FILTER_ALL_VALUE);
  const [preview, setPreview] = useState<{ item: GalleryArtifactItem; objectUrl: string } | null>(null);

  const themes = useMemo(() => collectDistinct(normalized.items, 'theme'), [normalized.items]);
  const locales = useMemo(() => collectDistinct(normalized.items, 'locale'), [normalized.items]);
  const viewports = useMemo(() => collectDistinct(normalized.items, 'viewport'), [normalized.items]);

  const filteredItems = useMemo(
    () =>
      normalized.items.filter((item) => {
        if (themeFilter !== FILTER_ALL_VALUE && item.theme !== themeFilter) {
          return false;
        }
        if (localeFilter !== FILTER_ALL_VALUE && item.locale !== localeFilter) {
          return false;
        }
        if (viewportFilter !== FILTER_ALL_VALUE && item.viewport !== viewportFilter) {
          return false;
        }
        return true;
      }),
    [normalized.items, themeFilter, localeFilter, viewportFilter],
  );

  if (normalized.items.length === 0) {
    return (
      <UIEmptyState
        title={t('workflow.artifacts.gallery.emptyTitle', undefined, 'No gallery screenshots')}
        description={t(
          'workflow.artifacts.gallery.emptyDescription',
          undefined,
          'Only safe PNG and WebP screenshot artifacts with compact metadata are displayed.',
        )}
      />
    );
  }

  const allLabel = t('workflow.artifacts.gallery.filterAll', undefined, 'All');
  const showFilters = themes.length > 1 || locales.length > 1 || viewports.length > 1;

  return (
    <div
      className={styles.galleryRoot}
      aria-label={label ?? t('workflow.artifacts.gallery.ariaLabel', undefined, 'Screenshot gallery')}
    >
      {showFilters && (
        <div className={styles.filterBar}>
          {themes.length > 1 && (
            <UISelect
              className={styles.filterSelect}
              aria-label={t('workflow.artifacts.gallery.filterTheme', undefined, 'Theme')}
              value={themeFilter}
              onChange={(value) => setThemeFilter(String(value))}
              options={[
                { value: FILTER_ALL_VALUE, label: `${t('workflow.artifacts.gallery.filterTheme', undefined, 'Theme')}: ${allLabel}` },
                ...themes.map((theme) => ({ value: theme, label: theme })),
              ]}
            />
          )}
          {locales.length > 1 && (
            <UISelect
              className={styles.filterSelect}
              aria-label={t('workflow.artifacts.gallery.filterLocale', undefined, 'Locale')}
              value={localeFilter}
              onChange={(value) => setLocaleFilter(String(value))}
              options={[
                { value: FILTER_ALL_VALUE, label: `${t('workflow.artifacts.gallery.filterLocale', undefined, 'Locale')}: ${allLabel}` },
                ...locales.map((locale) => ({ value: locale, label: locale })),
              ]}
            />
          )}
          {viewports.length > 1 && (
            <UISelect
              className={styles.filterSelect}
              aria-label={t('workflow.artifacts.gallery.filterViewport', undefined, 'Viewport')}
              value={viewportFilter}
              onChange={(value) => setViewportFilter(String(value))}
              options={[
                { value: FILTER_ALL_VALUE, label: `${t('workflow.artifacts.gallery.filterViewport', undefined, 'Viewport')}: ${allLabel}` },
                ...viewports.map((viewport) => ({ value: viewport, label: viewport })),
              ]}
            />
          )}
        </div>
      )}

      {filteredItems.length === 0 ? (
        <UIEmptyState
          description={t(
            'workflow.artifacts.gallery.noMatches',
            undefined,
            'No screenshots match the selected filters.',
          )}
        />
      ) : (
        <div className={styles.grid}>
          {filteredItems.map((item, idx) => {
            const resolvedUrl = resolveGalleryArtifactUrl(item, normalized.projectId, normalized.runId);
            const itemKey = `${item.artifactId}:${item.theme ?? ''}:${item.locale ?? ''}:${item.viewport ?? ''}:${idx}`;
            return (
              <GalleryCard
                key={itemKey}
                item={item}
                resolvedUrl={resolvedUrl}
                onSelect={(selected) => {
                  if (resolvedUrl) {
                    setPreview({ item: selected, objectUrl: resolvedUrl });
                  }
                }}
              />
            );
          })}
        </div>
      )}

      <GalleryPreviewModal preview={preview} onClose={() => setPreview(null)} />
    </div>
  );
}

function GalleryPreviewModal({
  preview,
  onClose,
}: {
  preview: { item: GalleryArtifactItem; objectUrl: string } | null;
  onClose: () => void;
}) {
  const { t } = useWorkflowStudioI18n();
  const modalImage = useGalleryImage(preview?.objectUrl ?? null, preview?.item.mime);
  return (
      <UIModal
        open={preview !== null}
        title={preview?.item.alt ?? preview?.item.state ?? preview?.item.artifactId}
        width="large"
        onCancel={onClose}
        footer={
          <UIButton onClick={onClose}>
            {t('workflow.artifacts.gallery.close', undefined, 'Close')}
          </UIButton>
        }
      >
        {preview && (
          <>
            <div className={styles.modalImageFrame}>
              {modalImage.status === 'ready' && modalImage.objectUrl ? (
                <img
                  src={modalImage.objectUrl}
                  alt={preview.item.alt ?? preview.item.state ?? preview.item.artifactId}
                  className={styles.modalImage}
                />
              ) : modalImage.status === 'loading' ? (
                <UISpin />
              ) : (
                <UIText size="sm" color="tertiary">
                  {t('workflow.artifacts.gallery.unavailable', undefined, 'Image unavailable')}
                </UIText>
              )}
            </div>
            <div className={styles.modalMeta}>
              <div className={styles.metaRow}>
                {preview.item.theme && <UITag>{preview.item.theme}</UITag>}
                {preview.item.locale && <UITag>{preview.item.locale}</UITag>}
                {preview.item.viewport && <UITag>{preview.item.viewport}</UITag>}
                {preview.item.state && <UITag>{preview.item.state}</UITag>}
                <UITag>{preview.item.mime}</UITag>
                {preview.item.sizeBytes !== undefined && <UITag>{formatByteSize(preview.item.sizeBytes)}</UITag>}
              </div>
              {preview.item.sha256 && (
                <UIText size="xs" color="tertiary" className={styles.hashText}>
                  {t('workflow.artifacts.gallery.sha256Label', { hash: preview.item.sha256 }, `SHA-256: ${preview.item.sha256}`)}
                </UIText>
              )}
            </div>
          </>
        )}
      </UIModal>
  );
}
