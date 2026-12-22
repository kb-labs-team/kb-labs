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
  UIMarkdownViewer,
  UIPage,
  UIPageHeader,
  UISelect,
  UISkeleton,
  UITag,
  useNotification,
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
import { sanitizeDiagramSvg, sanitizeDownloadFilename } from '../sanitize-svg.js';
import './ViewerPage.css';

export default function ViewerPage() {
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
    void import('mermaid')
      .then(({ default: mermaid }) => {
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          theme: mode === 'dark' ? 'dark' : 'default',
        });
        return mermaid.render(`viewer-${Date.now()}`, diagramContent);
      })
      .then(({ svg }) => {
        if (active) { setDiagramHtml(sanitizeDiagramSvg(svg)); }
      })
      .catch((reason: unknown) => {
        if (active) { setError(reason instanceof Error ? reason.message : 'Unable to render diagram.'); }
      });
    return () => { active = false; };
  }, [file, selectedFile, mode]);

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
          `Exported ${result.fileName}`,
          `Included ${result.fileCount} files; excluded ${result.excludedFiles} hidden or sensitive files.`,
        );
      } else {
        notify.success(`Exported ${result.fileName}`, `Included ${result.fileCount} files.`);
      }
    } catch (reason) {
      notify.error('Failed to export package', errorText(reason));
    }
  }

  async function importPackage(archive: File) {
    try {
      if (archive.size > 24 * 1024 * 1024) {
        throw new Error('ZIP archive exceeds the 24 MB limit.');
      }
      const encoded = await readAsBase64(archive);
      const imported = await postJson<{ id: string; title: string; fileCount: number; rejectedFiles: number }>(
        `${API}/import`,
        projectId,
        { fileName: archive.name, data: encoded },
      );
      updateParams({ source: imported.id });
      await refetchSources();
      notify.success(`Imported "${imported.title}"`, `${imported.fileCount} files added.`);
      if (imported.rejectedFiles > 0) {
        notify.info(
          'Some files were skipped',
          `Excluded ${imported.rejectedFiles} hidden or sensitive files.`,
        );
      }
    } catch (reason) {
      notify.error('Failed to import package', errorText(reason));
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
        title="Docs & architecture"
        description="Architecture map and project documents"
        actions={(
          <div className="kb-viewer-toolbar-actions">
            <UISelect
              aria-label="Document source"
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
              Import ZIP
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
              Export folder
            </UIButton>
          </div>
        )}
      />

      {isLoading ? (
        <UISkeleton active lines={8} />
      ) : dataError ? (
        <div className="kb-viewer-error-wrap">
          <UIErrorState
            layout="panel"
            icon={<UIIcon name="WarningOutlined" />}
            title="Unable to load architecture package"
            description={dataError.message}
            hint={dataError.hint}
            code={dataError.code}
            correlationId={dataError.correlationId}
            showRetry
            retryText="Retry"
            onRetry={() => void refetch()}
            secondaryAction={(
              <UIButton onClick={() => importInput.current?.click()}>
                Import ZIP
              </UIButton>
            )}
          />
        </div>
      ) : data ? (
        <section className="kb-viewer-main" aria-label="Document content">
          <div className="kb-viewer-node-header">
            <div className="kb-viewer-meta-row">
              <nav className="kb-viewer-breadcrumbs" aria-label="Architecture breadcrumbs">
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
                <span>{`Folder: ${folder || 'docs/architecture'}`}</span>
              </button>
            </div>

            {node?.summary && <p className="kb-viewer-summary">{node.summary}</p>}

            {node?.caseRefs.length ? (
              <div className="kb-viewer-case-refs">
                <span className="kb-viewer-case-refs-label">Related cases:</span>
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
                {selectedFile ?? node?.title ?? 'Document'}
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
                      <div className="kb-viewer-error-meta">{`Correlation ID: ${fileError.correlationId}`}</div>
                    )}
                  </>
                )}
              />
            )}

            {error && <UIAlert variant="error" showIcon message={error} />}

            <div className="kb-viewer-reading-body">
              {fileLoading ? (
                <UISkeleton active lines={8} />
              ) : selectedFile ? (
                renderSelected(selectedFile, file, converted, diagramHtml, convertOffice, selectDiagramNode)
              ) : (
                <div className="kb-viewer-empty-pane">
                  <UIEmptyState
                    icon={<UIIcon name="FileTextOutlined" />}
                    title="No document selected"
                    description="Select a diagram or document from the sidebar"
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
            title="Architecture package not found"
            description="No architecture.yaml found in the selected package."
            action={<UIButton variant="primary" onClick={() => importInput.current?.click()}>Import ZIP</UIButton>}
          />
        </div>
      )}
    </UIPage>
  );
}

function renderSelected(
  path: string,
  file: FileResponse | undefined,
  converted: ConvertedFile | undefined,
  diagramHtml: string,
  convertOffice: () => void,
  selectDiagramNode: (event: MouseEvent<HTMLDivElement>) => void,
) {
  const kind = kindFromPath(path);
  if (kind === 'office') {
    return (
      <div className="kb-viewer-office-prompt">
        <p className="kb-viewer-office-text">
          This document will be converted to PDF for preview. The original file remains unchanged.
        </p>
        <UIButton variant="primary" onClick={convertOffice}>
          Convert &amp; open PDF
        </UIButton>
        {converted && <PdfPreview converted={converted} />}
      </div>
    );
  }
  if (kind === 'pdf') {
    return converted ? <PdfPreview converted={converted} /> : <UISkeleton active lines={8} />;
  }
  if (kind === 'markdown') {
    return file?.content ? <UIMarkdownViewer content={file.content} /> : <UISkeleton active lines={8} />;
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
    return file?.content ? <pre className="kb-viewer-code-block">{file.content}</pre> : <UISkeleton active lines={8} />;
  }
  return file?.content ? (
    <pre className="kb-viewer-code-block">{file.content}</pre>
  ) : (
    <div className="kb-viewer-empty-pane">
      <UIEmptyState
        icon={<UIIcon name="FileOutlined" />}
        title="Preview unavailable"
        description="This file format cannot be previewed yet. Open or download the source file directly."
      />
    </div>
  );
}

function PdfPreview({ converted }: { converted: ConvertedFile }) {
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
      setPdfError('This browser does not support canvas PDF rendering.');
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
          Previous
        </UIButton>
        <span className="kb-viewer-pdf-meta">{pdf ? `${pageNumber} / ${pdf.numPages}` : 'Loading…'}</span>
        <UIButton
          size="small"
          disabled={!pdf || pageNumber >= pdf.numPages}
          onClick={() => setPageNumber((value) => Math.min(pdf?.numPages ?? value, value + 1))}
        >
          Next
        </UIButton>
        <UIButton
          size="small"
          aria-label="Zoom out"
          onClick={() => setScale((value) => Math.max(0.5, value - 0.15))}
        >
          −
        </UIButton>
        <span className="kb-viewer-pdf-meta">{`${Math.round(scale * 100)}%`}</span>
        <UIButton
          size="small"
          aria-label="Zoom in"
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
          Download PDF
        </UIButton>
      </div>
      {pdfError && <UIAlert variant="error" showIcon message={`Unable to render PDF: ${pdfError}`} />}
      <div className="kb-viewer-pdf-viewport">
        <canvas
          ref={canvasRef}
          aria-label={`PDF page ${pageNumber}`}
          className="kb-viewer-pdf-canvas"
        />
      </div>
    </div>
  );
}

function readAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? '');
      const separator = result.indexOf(',');
      if (separator < 0) { reject(new Error('Failed to read ZIP archive.')); }
      else { resolve(result.slice(separator + 1)); }
    };
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read ZIP archive.'));
    reader.readAsDataURL(file);
  });
}
