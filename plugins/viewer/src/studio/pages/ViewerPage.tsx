import { useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import {
  UIAlert,
  UIButton,
  UIEmptyState,
  UIErrorState,
  UIIcon,
  UIPage,
  UIPageHeader,
  UISelect,
  UISkeletonDetail,
  UITag,
  useNotification,
  usePluginI18n,
  useProjectScope,
  useTheme,
} from '@kb-labs/sdk/studio';
import type { ArchitectureNode, ViewerFileEntry } from '../../contracts/index.js';
import {
  API,
  buildViewerQuery,
  errorText,
  iconForEntry,
  kindFromPath,
  postJson,
  requestJson,
  useViewerRequest,
  type ConvertedFile,
  type FileResponse,
  type ViewerResponse,
  type ViewerSource,
} from '../api.js';
import { sanitizeDownloadFilename } from '../sanitize-svg.js';
import { MarkdownWithMermaid, renderSanitizedMermaid } from '../components/MarkdownWithMermaid.js';
import './ViewerPage.css';

export default function ViewerPage() {
  const { t } = usePluginI18n('@kb-labs/viewer');
  const projectId = useProjectScope();
  const { mode } = useTheme();
  const notify = useNotification();
  const [searchParams, setSearchParams] = useSearchParams();

  const source = searchParams.get('source') ?? 'workspace';
  const folder = searchParams.get('folder') ?? '';
  const selectedNodeParam = searchParams.get('node') ?? undefined;
  const selectedFileParam = searchParams.get('file') ?? undefined;

  const [converted, setConverted] = useState<ConvertedFile>();
  const [diagramHtml, setDiagramHtml] = useState('');
  const [error, setError] = useState<string>();
  const importInput = useRef<HTMLInputElement>(null);

  const updateParams = (next: { source?: string; folder?: string; node?: string; file?: string }) => {
    setSearchParams(buildViewerQuery(next), { replace: false });
  };

  useEffect(() => {
    setConverted(undefined);
    setDiagramHtml('');
    setError(undefined);
  }, [projectId, source, selectedFileParam]);

  const { data: sources, refetch: refetchSources } = useViewerRequest<ViewerSource[]>(
    `${API}/sources`,
    projectId,
  );
  const indexUrl = `${API}/index?${new URLSearchParams({ path: folder, source })}`;
  const { data, isLoading, error: dataError, refetch } = useViewerRequest<ViewerResponse>(
    indexUrl,
    projectId,
  );

  const selectedNodeId = selectedNodeParam ?? data?.architecture.root;
  const node = data?.architecture.nodes.find((item) => item.id === selectedNodeId);
  const selectedFile = selectedFileParam ?? node?.diagram ?? node?.documents[0];

  const fileUrl = `${API}/file?${new URLSearchParams({ path: selectedFile ?? '', source })}`;
  const { data: file, isLoading: fileLoading, error: fileError } = useViewerRequest<FileResponse>(
    fileUrl,
    projectId,
    Boolean(selectedFile && !['pdf', 'office'].includes(kindFromPath(selectedFile))),
  );

  // Auto-load PDF bytes when selectedFile is a PDF (e.g. chosen from the contextual sidebar).
  useEffect(() => {
    if (!selectedFile || kindFromPath(selectedFile) !== 'pdf') {
      setConverted(undefined);
      return;
    }
    let active = true;
    setError(undefined);
    void requestJson<FileResponse>(
      `${API}/file?path=${encodeURIComponent(selectedFile)}&source=${encodeURIComponent(source)}`,
      projectId,
    )
      .then((result) => {
        if (active) {
          setConverted({ path: selectedFile, pdfName: selectedFile.split('/').pop() ?? selectedFile, data: result.data ?? '' });
        }
      })
      .catch((reason: unknown) => {
        if (active) { setError(errorText(reason)); }
      });
    return () => { active = false; };
  }, [projectId, selectedFile, source]);

  const breadcrumbs = useMemo(() => {
    if (!node || !data) { return []; }
    const ancestors: ArchitectureNode[] = [];
    let current: ArchitectureNode | undefined = node;
    while (current) {
      ancestors.unshift(current);
      current = current.parent ? data.architecture.nodes.find((item) => item.id === current?.parent) : undefined;
    }
    return ancestors;
  }, [data, node]);

  useEffect(() => {
    let active = true;
    setDiagramHtml('');
    if (!file?.content || !selectedFile || kindFromPath(selectedFile) !== 'diagram' || !selectedFile.match(/\.(mmd|mermaid)$/i)) {
      return;
    }
    const diagramContent = file.content;
    void renderSanitizedMermaid(
      `viewer-${Date.now()}`,
      diagramContent,
      mode === 'dark' ? 'dark' : 'light',
    )
      .then((sanitized) => {
        if (active) { setDiagramHtml(sanitized); }
      })
      .catch((reason: unknown) => {
        if (active) { setError(reason instanceof Error ? reason.message : t('diagram.renderError', undefined, 'Unable to render diagram.')); }
      });
    return () => { active = false; };
  }, [file, selectedFile, mode, t]);

  async function convertOffice() {
    if (!selectedFile) { return; }
    setError(undefined);
    try {
      const result = await requestJson<ConvertedFile>(
        `${API}/convert?path=${encodeURIComponent(selectedFile)}&source=${encodeURIComponent(source)}`,
        projectId,
      );
      setConverted(result);
    } catch (reason) {
      setError(errorText(reason));
    }
  }

  async function exportPackage() {
    try {
      const result = await requestJson<{ fileName: string; fileCount: number; excludedFiles: number; data: string }>(
        `${API}/export?source=${encodeURIComponent(source)}`,
        projectId,
      );
      const blob = new Blob([Uint8Array.from(atob(result.data), (character) => character.charCodeAt(0))], { type: 'application/zip' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = sanitizeDownloadFilename(result.fileName);
      anchor.click();
      URL.revokeObjectURL(url);
      if (result.excludedFiles > 0) {
        notify.info(
          t('export.successTitle', { fileName: result.fileName }, 'Exported {fileName}'),
          t(
            'export.successExcluded',
            { count: result.fileCount, excluded: result.excludedFiles },
            '{count, plural, one {Included # file; } other {Included # files; }}{excluded, plural, one {excluded # hidden or sensitive file.} other {excluded # hidden or sensitive files.}}',
          ),
        );
      } else {
        notify.success(
          t('export.successTitle', { fileName: result.fileName }, 'Exported {fileName}'),
          t(
            'export.successIncluded',
            { count: result.fileCount },
            '{count, plural, one {Included # file.} other {Included # files.}}',
          ),
        );
      }
    } catch (reason) {
      notify.error(t('export.errorTitle', undefined, 'Failed to export package'), errorText(reason));
    }
  }

  async function importPackage(archive: File) {
    try {
      if (archive.size > 24 * 1024 * 1024) {
        throw new Error(t('import.sizeLimitError', undefined, 'ZIP archive exceeds the 24 MB limit.'));
      }
      const encoded = await readAsBase64(archive, t('import.readError', undefined, 'Failed to read ZIP archive.'));
      const imported = await postJson<{ id: string; title: string; fileCount: number; rejectedFiles: number }>(
        `${API}/import`,
        projectId,
        { fileName: archive.name, data: encoded },
      );
      updateParams({ source: imported.id });
      await refetchSources();
      notify.success(
        t('import.successTitle', { title: imported.title }, 'Imported "{title}"'),
        t('import.successDescription', { count: imported.fileCount }, '{count, plural, one {# file added.} other {# files added.}}'),
      );
      if (imported.rejectedFiles > 0) {
        notify.info(
          t('import.skippedTitle', undefined, 'Some files were skipped'),
          t(
            'import.skippedDescription',
            { count: imported.rejectedFiles },
            '{count, plural, one {Excluded # hidden or sensitive file.} other {Excluded # hidden or sensitive files.}}',
          ),
        );
      }
    } catch (reason) {
      notify.error(t('import.errorTitle', undefined, 'Failed to import package'), errorText(reason));
    } finally {
      if (importInput.current) { importInput.current.value = ''; }
    }
  }

  function selectDiagramNode(event: MouseEvent<HTMLDivElement>) {
    if (!(event.target instanceof Element)) { return; }
    const generatedId = event.target.closest('g.node')?.getAttribute('id') ?? '';
    const matched = data?.architecture.nodes.find((item) => generatedId.includes(`flowchart-${item.id}-`));
    if (matched) {
      updateParams({
        source,
        folder,
        node: matched.id,
        file: matched.diagram ?? matched.documents[0],
      });
    }
  }

  const visibleFiles = node
    ? [...new Set([...(node.diagram ? [node.diagram] : []), ...node.documents])].map((path) => ({
        path,
        name: path.split('/').pop() ?? path,
        kind: kindFromPath(path),
      }) as ViewerFileEntry)
    : [];

  const sourceOptions = (sources ?? [{ id: 'workspace', title: 'docs/architecture' }]).map((item) => ({
    value: item.id,
    label: item.title,
  }));

  return (
    <UIPage>
      <UIPageHeader
        title={t('page.title', undefined, 'Docs & architecture')}
        description={t('page.description', undefined, 'Architecture map and project documents')}
        actions={(
          <div className="kb-viewer-toolbar-actions">
            <UISelect
              aria-label={t('page.sourceAriaLabel', undefined, 'Document source')}
              className="kb-viewer-source-select"
              value={source}
              onChange={(value) => {
                if (typeof value === 'string') {
                  updateParams({ source: value });
                }
              }}
              options={sourceOptions}
            />
            <UIButton
              icon={<UIIcon name="UploadOutlined" />}
              onClick={() => importInput.current?.click()}
            >
              {t('common.importZip', undefined, 'Import ZIP')}
            </UIButton>
            <input
              ref={importInput}
              hidden
              type="file"
              accept=".zip,application/zip"
              onChange={(event) => {
                const selected = event.target.files?.[0];
                if (selected) { void importPackage(selected); }
              }}
            />
            <UIButton
              icon={<UIIcon name="DownloadOutlined" />}
              onClick={() => void exportPackage()}
            >
              {t('common.exportFolder', undefined, 'Export folder')}
            </UIButton>
          </div>
        )}
      />

      {isLoading ? (
        <UISkeletonDetail variant="document" />
      ) : dataError ? (
        <div className="kb-viewer-error-wrap">
          <UIErrorState
            layout="panel"
            icon={<UIIcon name="WarningOutlined" />}
            title={t('page.loadErrorTitle', undefined, 'Unable to load architecture package')}
            description={dataError.message}
            hint={dataError.hint}
            code={dataError.code}
            correlationId={dataError.correlationId}
            showRetry
            retryText={t('common.retry', undefined, 'Retry')}
            onRetry={() => void refetch()}
            secondaryAction={(
              <UIButton onClick={() => importInput.current?.click()}>
                {t('common.importZip', undefined, 'Import ZIP')}
              </UIButton>
            )}
          />
        </div>
      ) : data ? (
        <section className="kb-viewer-main" aria-label={t('page.contentAriaLabel', undefined, 'Document content')}>
          <div className="kb-viewer-node-header">
            <div className="kb-viewer-meta-row">
              <nav className="kb-viewer-breadcrumbs" aria-label={t('page.breadcrumbsAriaLabel', undefined, 'Architecture breadcrumbs')}>
                {breadcrumbs.map((item, index) => {
                  const isLast = index === breadcrumbs.length - 1;
                  return (
                    <span key={item.id} className="kb-viewer-breadcrumb-item">
                      {index > 0 && <span className="kb-viewer-breadcrumb-sep" aria-hidden="true">/</span>}
                      <button
                        type="button"
                        className={['kb-viewer-breadcrumb-button', isLast && 'kb-viewer-breadcrumb-current'].filter(Boolean).join(' ')}
                        aria-current={isLast ? 'location' : undefined}
                        onClick={() => updateParams({
                          source,
                          folder,
                          node: item.id,
                          file: item.diagram ?? item.documents[0],
                        })}
                      >
                        <span>{item.title}</span>
                        <span className="kb-viewer-level-tag">{item.level}</span>
                      </button>
                    </span>
                  );
                })}
              </nav>

              <button
                type="button"
                className="kb-viewer-folder-button"
                onClick={() => updateParams({
                  source,
                  folder: folder ? folder.split('/').slice(0, -1).join('/') : '',
                  node: selectedNodeId,
                  file: selectedFile,
                })}
              >
                <UIIcon name="FolderOutlined" />
                <span>{t('page.folderLabel', { folder: folder || 'docs/architecture' }, 'Folder: {folder}')}</span>
              </button>
            </div>

            {node?.summary && <p className="kb-viewer-summary">{node.summary}</p>}

            {node?.caseRefs.length ? (
              <div className="kb-viewer-case-refs">
                <span className="kb-viewer-case-refs-label">{t('page.relatedCases', undefined, 'Related cases:')}</span>
                {node.caseRefs.map((ref) => (
                  <UITag key={ref}>{ref}</UITag>
                ))}
              </div>
            ) : null}

            {visibleFiles.length > 0 && (
              <div className="kb-viewer-doc-switcher">
                {visibleFiles.map((item) => {
                  const isActive = selectedFile === item.path;
                  return (
                    <UIButton
                      key={item.path}
                      size="small"
                      variant="default"
                      className={isActive ? 'kb-viewer-file-chip-active' : undefined}
                      icon={<UIIcon name={iconForEntry(item.kind)} />}
                      onClick={() => updateParams({
                        source,
                        folder,
                        node: selectedNodeId,
                        file: item.path,
                      })}
                    >
                      {item.name}
                    </UIButton>
                  );
                })}
              </div>
            )}
          </div>

          <div className="kb-viewer-reading-surface">
            <div className="kb-viewer-reading-header">
              <h2 className={['kb-viewer-reading-title', selectedFile && 'kb-viewer-reading-path'].filter(Boolean).join(' ')}>
                {selectedFile ?? node?.title ?? t('page.defaultDocTitle', undefined, 'Document')}
              </h2>
            </div>

            {fileError && (
              <UIAlert
                variant="error"
                showIcon
                message={`${fileError.code}: ${fileError.message}`}
                description={(
                  <>
                    <div>{fileError.hint}</div>
                    {fileError.correlationId && (
                      <div className="kb-viewer-error-meta">
                        {t('page.correlationId', { id: fileError.correlationId }, 'Correlation ID: {id}')}
                      </div>
                    )}
                  </>
                )}
              />
            )}

            {error && <UIAlert variant="error" showIcon message={error} />}

            <div className="kb-viewer-reading-body">
              {fileLoading ? (
                <UISkeletonDetail variant="document" />
              ) : selectedFile ? (
                renderSelected(selectedFile, file, converted, diagramHtml, mode === 'dark' ? 'dark' : 'light', convertOffice, selectDiagramNode, t)
              ) : (
                <div className="kb-viewer-empty-pane">
                  <UIEmptyState
                    icon={<UIIcon name="FileTextOutlined" />}
                    title={t('page.noDocSelectedTitle', undefined, 'No document selected')}
                    description={t('page.noDocSelectedDescription', undefined, 'Select a diagram or document from the sidebar')}
                  />
                </div>
              )}
            </div>
          </div>
        </section>
      ) : (
        <div className="kb-viewer-empty-pane">
          <UIEmptyState
            icon={<UIIcon name="FolderOpenOutlined" />}
            title={t('page.packageNotFoundTitle', undefined, 'Architecture package not found')}
            description={t('page.packageNotFoundDescription', undefined, 'No architecture.yaml found in the selected package.')}
            action={<UIButton variant="primary" onClick={() => importInput.current?.click()}>{t('common.importZip', undefined, 'Import ZIP')}</UIButton>}
          />
        </div>
      )}
    </UIPage>
  );
}

type ViewerTranslateFn = (key: string, params?: Record<string, string | number>, fallback?: string) => string;

function renderSelected(
  path: string,
  file: FileResponse | undefined,
  converted: ConvertedFile | undefined,
  diagramHtml: string,
  themeMode: 'dark' | 'light',
  convertOffice: () => void,
  selectDiagramNode: (event: MouseEvent<HTMLDivElement>) => void,
  t: ViewerTranslateFn,
) {
  const kind = kindFromPath(path);
  if (kind === 'office') {
    return (
      <div className="kb-viewer-office-prompt">
        <p className="kb-viewer-office-text">
          {t('office.prompt', undefined, 'This document will be converted to PDF for preview. The original file remains unchanged.')}
        </p>
        <UIButton variant="primary" onClick={convertOffice}>
          {t('office.convertButton', undefined, 'Convert & open PDF')}
        </UIButton>
        {converted && <PdfPreview converted={converted} t={t} />}
      </div>
    );
  }
  if (kind === 'pdf') {
    return converted ? <PdfPreview converted={converted} t={t} /> : <UISkeletonDetail variant="document" />;
  }
  if (kind === 'markdown') {
    return file?.content ? <MarkdownWithMermaid content={file.content} mode={themeMode} t={t} /> : <UISkeletonDetail variant="document" />;
  }
  if (kind === 'diagram' && diagramHtml) {
    return (
      <div
        className="kb-viewer-diagram-container"
        onClick={selectDiagramNode}
        dangerouslySetInnerHTML={{ __html: diagramHtml }}
      />
    );
  }
  if (kind === 'diagram') {
    return file?.content ? <pre className="kb-viewer-code-block">{file.content}</pre> : <UISkeletonDetail variant="code" />;
  }
  return file?.content ? (
    <pre className="kb-viewer-code-block">{file.content}</pre>
  ) : (
    <div className="kb-viewer-empty-pane">
      <UIEmptyState
        icon={<UIIcon name="FileOutlined" />}
        title={t('preview.unavailableTitle', undefined, 'Preview unavailable')}
        description={t('preview.unavailableDescription', undefined, 'This file format cannot be previewed yet. Open or download the source file directly.')}
      />
    </div>
  );
}

function PdfPreview({ converted, t }: { converted: ConvertedFile; t: ViewerTranslateFn }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [pdf, setPdf] = useState<PDFDocumentProxy>();
  const [pageNumber, setPageNumber] = useState(1);
  const [scale, setScale] = useState(1);
  const [pdfError, setPdfError] = useState<string>();
  const url = useMemo(() => {
    const bytes = Uint8Array.from(atob(converted.data), (character) => character.charCodeAt(0));
    return URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
  }, [converted.data]);
  useEffect(() => () => URL.revokeObjectURL(url), [url]);

  useEffect(() => {
    let active = true;
    let loadingTask: PDFDocumentLoadingTask | undefined;
    setPdf(undefined);
    setPdfError(undefined);
    setPageNumber(1);
    const bytes = Uint8Array.from(atob(converted.data), (character) => character.charCodeAt(0));
    void import('pdfjs-dist')
      .then((pdfjs) => {
        pdfjs.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).toString();
        loadingTask = pdfjs.getDocument({ data: bytes });
        return loadingTask.promise;
      })
      .then((document) => {
        if (active) { setPdf(document); }
        else { void document.destroy(); }
      })
      .catch((reason: unknown) => {
        if (active) { setPdfError(errorText(reason)); }
      });
    return () => { active = false; void loadingTask?.destroy(); };
  }, [converted.data]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!pdf || !canvas) { return; }
    let cancelled = false;
    const context = canvas.getContext('2d');
    if (!context) {
      setPdfError(t('pdf.canvasUnsupported', undefined, 'This browser does not support canvas PDF rendering.'));
      return;
    }
    let renderTask: RenderTask | undefined;
    void pdf
      .getPage(pageNumber)
      .then((page) => {
        if (cancelled) { return; }
        const viewport = page.getViewport({ scale });
        const outputScale = window.devicePixelRatio || 1;
        canvas.width = Math.floor(viewport.width * outputScale);
        canvas.height = Math.floor(viewport.height * outputScale);
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;
        renderTask = page.render({
          canvasContext: context,
          viewport,
          transform: outputScale === 1 ? undefined : [outputScale, 0, 0, outputScale, 0, 0],
        });
        return renderTask.promise;
      })
      .catch((reason: unknown) => {
        if (!cancelled) { setPdfError(errorText(reason)); }
      });
    return () => { cancelled = true; renderTask?.cancel(); };
  }, [pdf, pageNumber, scale]);

  return (
    <div className="kb-viewer-pdf-shell">
      <div className="kb-viewer-pdf-toolbar">
        <UIButton
          size="small"
          disabled={!pdf || pageNumber <= 1}
          onClick={() => setPageNumber((value) => Math.max(1, value - 1))}
        >
          {t('pdf.previous', undefined, 'Previous')}
        </UIButton>
        <span className="kb-viewer-pdf-meta">{pdf ? `${pageNumber} / ${pdf.numPages}` : t('pdf.loading', undefined, 'Loading…')}</span>
        <UIButton
          size="small"
          disabled={!pdf || pageNumber >= pdf.numPages}
          onClick={() => setPageNumber((value) => Math.min(pdf?.numPages ?? value, value + 1))}
        >
          {t('pdf.next', undefined, 'Next')}
        </UIButton>
        <UIButton
          size="small"
          aria-label={t('pdf.zoomOutAria', undefined, 'Zoom out')}
          onClick={() => setScale((value) => Math.max(0.5, value - 0.15))}
        >
          −
        </UIButton>
        <span className="kb-viewer-pdf-meta">{`${Math.round(scale * 100)}%`}</span>
        <UIButton
          size="small"
          aria-label={t('pdf.zoomInAria', undefined, 'Zoom in')}
          onClick={() => setScale((value) => Math.min(2.5, value + 0.15))}
        >
          +
        </UIButton>
        <UIButton
          size="small"
          href={url}
          download={sanitizeDownloadFilename(converted.pdfName)}
          icon={<UIIcon name="DownloadOutlined" />}
        >
          {t('pdf.download', undefined, 'Download PDF')}
        </UIButton>
      </div>
      {pdfError && (
        <UIAlert
          variant="error"
          showIcon
          message={t('pdf.renderError', { error: pdfError }, 'Unable to render PDF: {error}')}
        />
      )}
      <div className="kb-viewer-pdf-viewport">
        <canvas
          ref={canvasRef}
          aria-label={t('pdf.pageAria', { page: pageNumber }, 'PDF page {page}')}
          className="kb-viewer-pdf-canvas"
        />
      </div>
    </div>
  );
}

function readAsBase64(file: File, readErrorMessage: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? '');
      const separator = result.indexOf(',');
      if (separator < 0) { reject(new Error(readErrorMessage)); }
      else { resolve(result.slice(separator + 1)); }
    };
    reader.onerror = () => reject(reader.error ?? new Error(readErrorMessage));
    reader.readAsDataURL(file);
  });
}
