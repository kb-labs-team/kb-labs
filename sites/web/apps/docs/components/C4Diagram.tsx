'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { useLocale } from 'next-intl';
import { Check, Copy, Maximize2, RotateCcw, X, ZoomIn, ZoomOut } from 'lucide-react';
import {
  C4_DIAGRAMS,
  renderC4Mermaid,
  type C4DiagramId,
  type C4GraphDiagram,
  type C4GraphNode,
  type C4Locale,
  type C4SequenceDiagram,
  type C4SequenceStep,
} from '@/lib/c4-diagrams';
import s from './C4Diagram.module.css';

const GRAPH_MIN_ZOOM = 0.5;
const GRAPH_MAX_ZOOM = 3;
const GRAPH_ZOOM_STEP = 0.2;

const SEQ_MIN_ZOOM = 0.75;
const SEQ_MAX_ZOOM = 2;
const SEQ_ZOOM_STEP = 0.2;

const KIND_LABELS: Record<C4Locale, Record<C4GraphNode['kind'], string>> = {
  en: {
    person: 'Actor',
    system: 'Software System',
    container: 'Container',
    component: 'Component',
    store: 'Data Store',
    external: 'External System',
    remote: 'Remote Execution',
  },
  ru: {
    person: 'Актор',
    system: 'Система',
    container: 'Контейнер',
    component: 'Компонент',
    store: 'Хранилище',
    external: 'Внешняя система',
    remote: 'Удалённый контур',
  },
};

const UI_COPY: Record<C4Locale, {
  copyMermaid: string;
  copiedMermaid: string;
  expand: string;
  closeModal: string;
  zoomIn: string;
  zoomOut: string;
  resetZoom: string;
  hintGraph: string;
  hintSeq: string;
  hintFullscreenGraph: string;
  hintFullscreenSeq: string;
  paths: string;
  symbols: string;
  close: string;
}> = {
  en: {
    copyMermaid: 'Copy Mermaid',
    copiedMermaid: 'Copied',
    expand: 'Fullscreen',
    closeModal: 'Close fullscreen',
    zoomIn: 'Zoom in',
    zoomOut: 'Zoom out',
    resetZoom: 'Reset zoom',
    hintGraph: 'Click any node to inspect source paths and contracts.',
    hintSeq: 'Click any step to inspect exact files, symbols, and guarantees.',
    hintFullscreenGraph: 'Scroll to zoom · Drag to pan · Click a node to inspect · Esc to close',
    hintFullscreenSeq: 'Click any step to inspect · Esc to close',
    paths: 'Paths',
    symbols: 'Symbols',
    close: 'Clear selection',
  },
  ru: {
    copyMermaid: 'Mermaid',
    copiedMermaid: 'Скопировано',
    expand: 'На весь экран',
    closeModal: 'Закрыть',
    zoomIn: 'Увеличить',
    zoomOut: 'Уменьшить',
    resetZoom: 'Сбросить масштаб',
    hintGraph: 'Нажмите на любой узел, чтобы посмотреть пути и контракты.',
    hintSeq: 'Нажмите на любой шаг, чтобы увидеть файлы, символы и гарантии.',
    hintFullscreenGraph: 'Колесо — масштаб · Перетаскивание — панорама · Клик по узлу — детали · Esc — закрыть',
    hintFullscreenSeq: 'Нажмите на шаг для деталей · Esc — закрыть',
    paths: 'Пути',
    symbols: 'Символы',
    close: 'Сбросить выбор',
  },
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function truncateLine(line: string, maxChars: number): string {
  if (line.length <= maxChars) return line;
  return `${line.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function wrapBySpaces(text: string, maxChars: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [''];
  const lines: string[] = [];
  let current = words[0]!;
  for (let i = 1; i < words.length; i += 1) {
    const word = words[i]!;
    if (`${current} ${word}`.length <= maxChars) {
      current = `${current} ${word}`;
    } else {
      lines.push(current);
      current = word;
    }
  }
  lines.push(current);
  return lines;
}

function wrapSvgLines(
  text: string,
  maxWidthPx: number,
  charWidth: number,
  maxLines: number,
): string[] {
  const maxChars = Math.max(8, Math.floor(maxWidthPx / charWidth));
  if (text.length <= maxChars) return [text];

  let rawLines: string[] = [];
  if (text.includes(' · ')) {
    const segments = text.split(' · ').map((seg) => seg.trim()).filter(Boolean);
    let current = '';
    for (const seg of segments) {
      const candidate = current ? `${current} · ${seg}` : seg;
      if (candidate.length <= maxChars) {
        current = candidate;
      } else {
        if (current) rawLines.push(current);
        if (seg.length <= maxChars) {
          current = seg;
        } else {
          const split = wrapBySpaces(seg, maxChars);
          rawLines.push(...split.slice(0, -1));
          current = split[split.length - 1]!;
        }
      }
    }
    if (current) rawLines.push(current);
  } else {
    rawLines = wrapBySpaces(text, maxChars);
  }

  if (rawLines.length <= maxLines) {
    return rawLines.map((line) => truncateLine(line, maxChars));
  }

  const head = rawLines.slice(0, maxLines - 1).map((line) => truncateLine(line, maxChars));
  const tail = rawLines.slice(maxLines - 1).join(' ');
  head.push(truncateLine(tail, maxChars));
  return head;
}

function edgePathFromNodes(from: C4GraphNode, to: C4GraphNode): string {
  const x1 = from.x + from.w / 2;
  const y1 = from.y + from.h / 2;
  const x2 = to.x + to.w / 2;
  const y2 = to.y + to.h / 2;
  const dx = x2 - x1;
  const dy = y2 - y1;
  if (Math.abs(dx) >= Math.abs(dy)) {
    const startX = dx >= 0 ? from.x + from.w : from.x;
    const endX = dx >= 0 ? to.x : to.x + to.w;
    const midX = (startX + endX) / 2;
    return `M ${startX} ${y1} L ${midX} ${y1} L ${midX} ${y2} L ${endX} ${y2}`;
  }
  const startY = dy >= 0 ? from.y + from.h : from.y;
  const endY = dy >= 0 ? to.y : to.y + to.h;
  const midY = (startY + endY) / 2;
  return `M ${x1} ${startY} L ${x1} ${midY} L ${x2} ${midY} L ${x2} ${endY}`;
}

interface GraphSvgProps {
  spec: C4GraphDiagram;
  locale: C4Locale;
  idSuffix: 'inline' | 'fs';
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  hoveredId: string | null;
  onHover: (id: string | null) => void;
  className?: string;
}

function GraphSvg({
  spec,
  locale,
  idSuffix,
  selectedId,
  onSelect,
  hoveredId,
  onHover,
  className,
}: GraphSvgProps) {
  const activeId = hoveredId ?? selectedId;

  const nodeMap = useMemo(
    () => new Map(spec.nodes.map((node) => [node.id, node])),
    [spec.nodes],
  );

  const connectedNodes = useMemo(() => {
    const set = new Set<string>();
    if (!activeId) return set;
    set.add(activeId);
    for (const edge of spec.edges) {
      if (edge.from === activeId) set.add(edge.to);
      if (edge.to === activeId) set.add(edge.from);
    }
    return set;
  }, [activeId, spec.edges]);

  const markerId = `c4-arrow-${spec.id}-${idSuffix}`;
  const markerActiveId = `c4-arrow-active-${spec.id}-${idSuffix}`;

  return (
    <svg
      className={className}
      viewBox={`0 0 ${spec.width} ${spec.height}`}
      role="img"
      aria-label={spec.title[locale]}
    >
      <defs>
        <marker
          id={markerId}
          viewBox="0 0 10 10"
          refX="8.5"
          refY="5"
          markerWidth="6"
          markerHeight="6"
          orient="auto-start-reverse"
        >
          <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" className={s.arrowHead} />
        </marker>
        <marker
          id={markerActiveId}
          viewBox="0 0 10 10"
          refX="8.5"
          refY="5"
          markerWidth="6"
          markerHeight="6"
          orient="auto-start-reverse"
        >
          <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" className={s.arrowHeadActive} />
        </marker>
        {spec.groups.map((group) => (
          <clipPath key={`gclip-${group.id}`} id={`c4-gclip-${spec.id}-${idSuffix}-${group.id}`}>
            <rect x={group.x + 8} y={group.y + 2} width={Math.max(0, group.w - 16)} height={24} />
          </clipPath>
        ))}
        {spec.nodes.map((node) => (
          <clipPath key={`nclip-${node.id}`} id={`c4-clip-${spec.id}-${idSuffix}-${node.id}`}>
            <rect x={node.x + 6} y={node.y + 4} width={Math.max(0, node.w - 12)} height={Math.max(0, node.h - 8)} />
          </clipPath>
        ))}
      </defs>

      {/* Trust-boundary groups */}
      {spec.groups.map((group) => (
        <g
          key={group.id}
          className={`${s.group}${group.tone === 'accent' ? ` ${s.groupAccent}` : ''}${group.tone === 'remote' ? ` ${s.groupRemote}` : ''}`}
        >
          <rect
            x={group.x}
            y={group.y}
            width={group.w}
            height={group.h}
            rx={10}
            className={s.groupRect}
          />
          <g clipPath={`url(#c4-gclip-${spec.id}-${idSuffix}-${group.id})`}>
            <text x={group.x + 12} y={group.y + 19} className={s.groupLabel}>
              {group.label.en}
            </text>
            {group.sublabel && (
              <text
                x={group.x + group.w - 12}
                y={group.y + 19}
                textAnchor="end"
                className={s.groupSublabel}
              >
                {group.sublabel.en}
              </text>
            )}
          </g>
        </g>
      ))}

      {/* Edges (lines first, pills rendered above nodes) */}
      {spec.edges.map((edge) => {
        const from = nodeMap.get(edge.from);
        const to = nodeMap.get(edge.to);
        if (!from || !to) return null;
        const d = edge.path ?? edgePathFromNodes(from, to);
        const isActive = activeId !== null && (edge.from === activeId || edge.to === activeId);
        const isDimmed = activeId !== null && !isActive;
        return (
          <g
            key={edge.id}
            className={`${s.edge}${isActive ? ` ${s.edgeActive}` : ''}${isDimmed ? ` ${s.edgeDim}` : ''}`}
          >
            <path
              d={d}
              fill="none"
              className={edge.dashed ? s.edgePathDashed : s.edgePath}
              markerEnd={`url(#${isActive ? markerActiveId : markerId})`}
            />
          </g>
        );
      })}

      {/* Nodes */}
      {spec.nodes.map((node) => {
        const isSelected = selectedId === node.id;
        const isConnected = activeId === null || connectedNodes.has(node.id);
        const cx = node.x + 12;
        const textMaxW = Math.max(40, node.w - 22);
        const kindLines = wrapSvgLines(KIND_LABELS.en[node.kind].toUpperCase(), textMaxW, 5.2, 1);
        const isCompact = node.h < 70;
        const titleLines = wrapSvgLines(node.title.en, textMaxW, 6.8, isCompact ? 1 : 2);
        const techLines = wrapSvgLines(node.tech, textMaxW, 5.8, isCompact ? 1 : 2);

        const titleY = node.y + (node.h >= 96 ? 38 : isCompact ? 31 : 33);
        const titleLineHeight = 13.5;
        const techY = titleY + titleLines.length * titleLineHeight + 3;
        const techLineHeight = 11.5;

        return (
          <g
            key={node.id}
            className={`${s.node} ${s[`kind_${node.kind}`]}${isSelected ? ` ${s.nodeSelected}` : ''}${!isConnected ? ` ${s.nodeDim}` : ''}`}
            tabIndex={0}
            role="button"
            aria-pressed={isSelected}
            aria-label={`${node.title.en} (${node.tech})`}
            onMouseEnter={() => onHover(node.id)}
            onMouseLeave={() => onHover(null)}
            onClick={() => onSelect(selectedId === node.id ? null : node.id)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onSelect(selectedId === node.id ? null : node.id);
              }
            }}
          >
            <title>{`${node.title.en} — ${node.tech}`}</title>
            <rect
              x={node.x}
              y={node.y}
              width={node.w}
              height={node.h}
              rx={8}
              className={s.nodeRect}
            />
            {(node.kind === 'system' || node.kind === 'container' || node.kind === 'component') && (
              <rect
                x={node.x}
                y={node.y + 8}
                width={3}
                height={node.h - 16}
                rx={1.5}
                className={s.nodeAccentBar}
              />
            )}
            {node.kind === 'store' && (
              <path
                d={`M ${node.x + 12} ${node.y + 10} H ${node.x + node.w - 12}`}
                className={s.storeRule}
              />
            )}
            <g clipPath={`url(#c4-clip-${spec.id}-${idSuffix}-${node.id})`}>
              <text x={cx} y={node.y + 18} className={s.nodeKindLabel}>
                {kindLines[0]}
              </text>
              <text x={cx} y={titleY} className={s.nodeTitle}>
                {titleLines.map((line, i) => (
                  <tspan key={i} x={cx} dy={i === 0 ? 0 : titleLineHeight}>
                    {line}
                  </tspan>
                ))}
              </text>
              <text x={cx} y={techY} className={s.nodeTech}>
                {techLines.map((line, i) => (
                  <tspan key={i} x={cx} dy={i === 0 ? 0 : techLineHeight}>
                    {line}
                  </tspan>
                ))}
              </text>
            </g>
          </g>
        );
      })}

      {/* Edge protocol pills rendered above nodes & group borders so they never clip */}
      {spec.edges.map((edge) => {
        const proto = edge.protocol ?? edge.label?.en;
        if (!proto || edge.lx === undefined || edge.ly === undefined) return null;
        const isActive = activeId !== null && (edge.from === activeId || edge.to === activeId);
        const isDimmed = activeId !== null && !isActive;
        return (
          <g
            key={`${edge.id}-pill`}
            className={`${s.edge}${isActive ? ` ${s.edgeActive}` : ''}${isDimmed ? ` ${s.edgeDim}` : ''}`}
            pointerEvents="none"
          >
            <rect
              x={edge.lx - (proto.length * 3.2 + 7)}
              y={edge.ly - 9}
              width={proto.length * 6.4 + 14}
              height={17}
              rx={4}
              className={s.edgePill}
            />
            <text
              x={edge.lx}
              y={edge.ly + 2.5}
              textAnchor="middle"
              className={s.edgeLabel}
            >
              {proto}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

function SequenceCanvas({
  spec,
  selectedId,
  onSelect,
  zoom = 1,
  fullscreen = false,
}: {
  spec: C4SequenceDiagram;
  selectedId: string | null;
  onSelect: (id: string) => void;
  zoom?: number;
  fullscreen?: boolean;
}) {
  const participantIndex = useMemo(
    () => new Map(spec.participants.map((p, i) => [p.id, i])),
    [spec.participants],
  );
  const participantMap = useMemo(
    () => new Map(spec.participants.map((p) => [p.id, p])),
    [spec.participants],
  );

  const colCount = spec.participants.length;
  const style = {
    '--cols': colCount,
    '--seq-zoom': zoom,
  } as CSSProperties;

  return (
    <div
      className={`${s.seqInner}${fullscreen ? ` ${s.seqInnerFs}` : ''}`}
      style={style}
    >
      <div className={s.seqHeaderRow}>
        {spec.participants.map((p) => (
          <div key={p.id} className={s.seqParticipant}>
            <span className={s.seqPartTitle}>{p.label.en}</span>
            {p.sublabel && <code className={s.seqPartSub}>{p.sublabel}</code>}
          </div>
        ))}
      </div>

      <div className={s.seqBody}>
        <div className={s.seqLifelines} aria-hidden="true">
          {spec.participants.map((p) => (
            <div key={p.id} className={s.seqLifelineCell}>
              <span className={s.seqLifeline} />
            </div>
          ))}
        </div>

        <div className={s.seqSteps}>
          {spec.steps.map((step) => {
            const fromIdx = participantIndex.get(step.from) ?? 0;
            const toIdx = participantIndex.get(step.to) ?? 0;
            const leftPct = ((Math.min(fromIdx, toIdx) + 0.5) / colCount) * 100;
            const rightPct = ((Math.max(fromIdx, toIdx) + 0.5) / colCount) * 100;
            const widthPct = Math.max(rightPct - leftPct, 2);
            const isReverse = toIdx < fromIdx;
            const isSelected = selectedId === step.id;
            const toneClass = step.tone ? s[`tone_${step.tone}`] : '';
            const fromLabel = participantMap.get(step.from)?.label.en ?? step.from;
            const toLabel = participantMap.get(step.to)?.label.en ?? step.to;

            return (
              <button
                key={step.id}
                type="button"
                className={`${s.seqStepBtn}${isSelected ? ` ${s.seqStepActive}` : ''} ${toneClass}`}
                onClick={() => onSelect(step.id)}
                aria-pressed={isSelected}
              >
                <div className={s.seqLabelRow}>
                  <span className={s.seqNum}>{step.num}</span>
                  <span className={s.seqProto}>{step.protocol}</span>
                  <span className={s.seqLabel}>{step.label.en}</span>
                  <span className={s.seqRoute}>
                    {fromLabel} → {toLabel}
                  </span>
                </div>
                <div
                  className={s.seqTrack}
                  style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                >
                  <div className={`${s.seqLine}${step.dashed ? ` ${s.seqLineDashed}` : ''}${isReverse ? ` ${s.seqLineRev}` : ''}`} />
                </div>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function InspectorPanel({
  node,
  step,
  locale,
  hint,
  onClear,
  className,
}: {
  node: C4GraphNode | null;
  step: C4SequenceStep | null;
  locale: C4Locale;
  hint: string;
  onClear?: () => void;
  className?: string;
}) {
  const copy = UI_COPY[locale];

  return (
    <div className={`${s.inspector}${className ? ` ${className}` : ''}`}>
      {node ? (
        <div className={s.inspectorContent}>
          <div className={s.inspectorHead}>
            <div className={s.inspectorTitleRow}>
              <span className={s.inspectorKind}>{KIND_LABELS.en[node.kind]}</span>
              <strong className={s.inspectorTitle}>{node.title.en}</strong>
              <code className={s.inspectorTech}>{node.tech}</code>
            </div>
            {onClear && (
              <button
                type="button"
                className={s.closeBtn}
                onClick={onClear}
                aria-label={copy.close}
                title={copy.close}
              >
                <X size={14} aria-hidden="true" />
              </button>
            )}
          </div>
          <p className={s.inspectorDesc}>{node.desc[locale]}</p>
          <div className={s.inspectorMeta}>
            <div className={s.metaGroup}>
              <span className={s.metaLabel}>{copy.paths}</span>
              <div className={s.chips}>
                {node.paths.map((p) => (
                  <code key={p} className={s.chip}>{p}</code>
                ))}
              </div>
            </div>
            {node.symbols && node.symbols.length > 0 && (
              <div className={s.metaGroup}>
                <span className={s.metaLabel}>{copy.symbols}</span>
                <div className={s.chips}>
                  {node.symbols.map((sym) => (
                    <code key={sym} className={`${s.chip} ${s.chipSym}`}>{sym}</code>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      ) : step ? (
        <div className={s.inspectorContent}>
          <div className={s.inspectorHead}>
            <div className={s.inspectorTitleRow}>
              <span className={s.inspectorKind}>{step.num} · {step.protocol}</span>
              <strong className={s.inspectorTitle}>{step.label.en}</strong>
            </div>
          </div>
          <p className={s.inspectorDesc}>{step.detail[locale]}</p>
          <div className={s.inspectorMeta}>
            <div className={s.metaGroup}>
              <span className={s.metaLabel}>{copy.paths}</span>
              <div className={s.chips}>
                {step.paths.map((p) => (
                  <code key={p} className={s.chip}>{p}</code>
                ))}
              </div>
            </div>
            {step.symbols && step.symbols.length > 0 && (
              <div className={s.metaGroup}>
                <span className={s.metaLabel}>{copy.symbols}</span>
                <div className={s.chips}>
                  {step.symbols.map((sym) => (
                    <code key={sym} className={`${s.chip} ${s.chipSym}`}>{sym}</code>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      ) : (
        <p className={s.inspectorHint}>{hint}</p>
      )}
    </div>
  );
}

export function C4Diagram({ id }: { id: C4DiagramId }) {
  const rawLocale = useLocale();
  const locale: C4Locale = rawLocale === 'ru' ? 'ru' : 'en';
  const spec = C4_DIAGRAMS[id];

  const [copied, setCopied] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(
    spec?.kind === 'sequence' ? (spec.steps[0]?.id ?? null) : null,
  );
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [isPanning, setIsPanning] = useState(false);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const zoomRef = useRef(zoom);
  const panRef = useRef(pan);
  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    moved: boolean;
  } | null>(null);
  const suppressClickRef = useRef(false);

  useEffect(() => {
    zoomRef.current = zoom;
  }, [zoom]);

  useEffect(() => {
    panRef.current = pan;
  }, [pan]);

  const minZoom = spec?.kind === 'graph' ? GRAPH_MIN_ZOOM : SEQ_MIN_ZOOM;
  const maxZoom = spec?.kind === 'graph' ? GRAPH_MAX_ZOOM : SEQ_MAX_ZOOM;
  const zoomStep = spec?.kind === 'graph' ? GRAPH_ZOOM_STEP : SEQ_ZOOM_STEP;

  const resetView = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);

  const zoomBy = useCallback(
    (delta: number) => {
      const prevZoom = zoomRef.current;
      const nextZoom = Number(clamp(prevZoom + delta, minZoom, maxZoom).toFixed(2));
      if (nextZoom === prevZoom) return;

      if (spec?.kind === 'graph' && viewportRef.current) {
        const rect = viewportRef.current.getBoundingClientRect();
        const cx = rect.width / 2;
        const cy = rect.height / 2;
        const prevPan = panRef.current;
        const localX = (cx - prevPan.x) / prevZoom;
        const localY = (cy - prevPan.y) / prevZoom;
        const nextPan = {
          x: cx - localX * nextZoom,
          y: cy - localY * nextZoom,
        };
        panRef.current = nextPan;
        setPan(nextPan);
      }

      zoomRef.current = nextZoom;
      setZoom(nextZoom);
    },
    [minZoom, maxZoom, spec?.kind],
  );

  const openFullscreen = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setIsFullscreen(true);
  }, []);

  const closeFullscreen = useCallback(() => {
    setIsFullscreen(false);
    setIsPanning(false);
    dragStateRef.current = null;
  }, []);

  // Body scroll lock & keyboard shortcuts when fullscreen modal is open
  useEffect(() => {
    if (!isFullscreen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isEditable =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        target?.isContentEditable;

      if (e.key === 'Escape') {
        e.preventDefault();
        closeFullscreen();
        return;
      }
      if (isEditable) return;

      if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        zoomBy(zoomStep);
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        zoomBy(-zoomStep);
      } else if (e.key === '0') {
        e.preventDefault();
        resetView();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [isFullscreen, closeFullscreen, zoomBy, zoomStep, resetView]);

  // Non-passive wheel zoom centered on cursor inside graph fullscreen viewport
  useEffect(() => {
    if (!isFullscreen || spec?.kind !== 'graph') return;
    const el = viewportRef.current;
    if (!el) return;

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const cx = e.clientX - rect.left;
      const cy = e.clientY - rect.top;
      const prevZoom = zoomRef.current;
      const prevPan = panRef.current;
      const factor = Math.exp(-e.deltaY * 0.0018);
      const nextZoom = Number(clamp(prevZoom * factor, GRAPH_MIN_ZOOM, GRAPH_MAX_ZOOM).toFixed(3));
      if (nextZoom === prevZoom) return;

      const localX = (cx - prevPan.x) / prevZoom;
      const localY = (cy - prevPan.y) / prevZoom;
      const nextPan = {
        x: cx - localX * nextZoom,
        y: cy - localY * nextZoom,
      };
      zoomRef.current = nextZoom;
      panRef.current = nextPan;
      setZoom(nextZoom);
      setPan(nextPan);
    };

    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [isFullscreen, spec?.kind]);

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    suppressClickRef.current = false;
    dragStateRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originX: panRef.current.x,
      originY: panRef.current.y,
      moved: false,
    };
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) >= 5) {
      drag.moved = true;
      suppressClickRef.current = true;
      setIsPanning(true);
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // ignore pointer capture issues
      }
    }
    if (drag.moved) {
      const nextPan = { x: drag.originX + dx, y: drag.originY + dy };
      panRef.current = nextPan;
      setPan(nextPan);
    }
  };

  const onPointerEnd = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragStateRef.current = null;
    if (drag.moved) {
      setIsPanning(false);
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
    }
  };

  const onClickCapture = (e: React.MouseEvent<HTMLDivElement>) => {
    if (suppressClickRef.current) {
      e.preventDefault();
      e.stopPropagation();
      suppressClickRef.current = false;
    }
  };

  if (!spec) return null;

  const copy = UI_COPY[locale];

  const selectedNode =
    spec.kind === 'graph' && selectedId
      ? spec.nodes.find((node) => node.id === selectedId) ?? null
      : null;
  const selectedStep =
    spec.kind === 'sequence' && selectedId
      ? spec.steps.find((st) => st.id === selectedId) ?? null
      : null;

  const onCopyMermaid = async () => {
    try {
      await navigator.clipboard.writeText(renderC4Mermaid(id, locale));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // ignore clipboard errors
    }
  };

  const zoomPct = Math.round(zoom * 100);

  const modal =
    isFullscreen && typeof document !== 'undefined'
      ? createPortal(
          <div
            className={s.modalBackdrop}
            role="presentation"
            onClick={(e) => {
              if (e.target === e.currentTarget) closeFullscreen();
            }}
          >
            <div
              className={s.modalDialog}
              role="dialog"
              aria-modal="true"
              aria-label={`${spec.level}: ${spec.title[locale]}`}
            >
              <div className={s.modalHeader}>
                <div className={s.headerLeft}>
                  <span className={s.levelBadge}>{spec.level}</span>
                  <div className={s.titleBlock}>
                    <span className={s.title}>{spec.title[locale]}</span>
                    <span className={s.subtitle}>{spec.subtitle[locale]}</span>
                  </div>
                </div>

                <div className={s.modalToolbar}>
                  <div className={s.zoomControls} role="group" aria-label={copy.resetZoom}>
                    <button
                      type="button"
                      className={s.zoomBtn}
                      onClick={() => zoomBy(-zoomStep)}
                      disabled={zoom <= minZoom}
                      aria-label={copy.zoomOut}
                      title={copy.zoomOut}
                    >
                      <ZoomOut size={14} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className={s.zoomReadout}
                      onClick={resetView}
                      aria-label={copy.resetZoom}
                      title={copy.resetZoom}
                    >
                      {zoomPct}%
                    </button>
                    <button
                      type="button"
                      className={s.zoomBtn}
                      onClick={() => zoomBy(zoomStep)}
                      disabled={zoom >= maxZoom}
                      aria-label={copy.zoomIn}
                      title={copy.zoomIn}
                    >
                      <ZoomIn size={14} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className={s.zoomBtn}
                      onClick={resetView}
                      aria-label={copy.resetZoom}
                      title={copy.resetZoom}
                    >
                      <RotateCcw size={13} aria-hidden="true" />
                    </button>
                  </div>

                  <button
                    type="button"
                    className={`${s.actionBtn}${copied ? ` ${s.copyBtnDone}` : ''}`}
                    onClick={onCopyMermaid}
                    aria-label={copied ? copy.copiedMermaid : copy.copyMermaid}
                  >
                    {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                    <span className={s.btnLabel}>{copied ? copy.copiedMermaid : copy.copyMermaid}</span>
                  </button>

                  <button
                    type="button"
                    className={`${s.actionBtn} ${s.iconOnlyBtn}`}
                    onClick={closeFullscreen}
                    aria-label={copy.closeModal}
                    title={copy.closeModal}
                  >
                    <X size={15} aria-hidden="true" />
                  </button>
                </div>
              </div>

              {spec.kind === 'graph' ? (
                <div
                  ref={viewportRef}
                  className={`${s.modalBody} ${s.panZoomViewport}${isPanning ? ` ${s.isPanning}` : ''}`}
                  onPointerDown={onPointerDown}
                  onPointerMove={onPointerMove}
                  onPointerUp={onPointerEnd}
                  onPointerCancel={onPointerEnd}
                  onClickCapture={onClickCapture}
                >
                  <div
                    className={s.panZoomStage}
                    style={{
                      transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
                    }}
                  >
                    <GraphSvg
                      spec={spec}
                      locale={locale}
                      idSuffix="fs"
                      selectedId={selectedId}
                      onSelect={setSelectedId}
                      hoveredId={hoveredId}
                      onHover={setHoveredId}
                      className={s.svgFs}
                    />
                  </div>
                </div>
              ) : (
                <div className={`${s.modalBody} ${s.modalSeqBody}`}>
                  <SequenceCanvas
                    spec={spec}
                    selectedId={selectedId}
                    onSelect={(stepId) => setSelectedId(stepId)}
                    zoom={zoom}
                    fullscreen
                  />
                </div>
              )}

              <InspectorPanel
                node={selectedNode}
                step={selectedStep}
                locale={locale}
                hint={spec.kind === 'graph' ? copy.hintFullscreenGraph : copy.hintFullscreenSeq}
                onClear={spec.kind === 'graph' ? () => setSelectedId(null) : undefined}
                className={s.modalInspector}
              />
            </div>
          </div>,
          document.body,
        )
      : null;

  return (
    <>
      <figure className={s.card} aria-label={`${spec.level}: ${spec.title[locale]}`}>
        <figcaption className={s.header}>
          <div className={s.headerLeft}>
            <span className={s.levelBadge}>{spec.level}</span>
            <div className={s.titleBlock}>
              <span className={s.title}>{spec.title[locale]}</span>
              <span className={s.subtitle}>{spec.subtitle[locale]}</span>
            </div>
          </div>
          <div className={s.headerActions}>
            <button
              type="button"
              className={s.actionBtn}
              onClick={openFullscreen}
              aria-label={copy.expand}
              title={copy.expand}
            >
              <Maximize2 size={13} aria-hidden="true" />
              <span>{copy.expand}</span>
            </button>
            <button
              type="button"
              className={`${s.actionBtn}${copied ? ` ${s.copyBtnDone}` : ''}`}
              onClick={onCopyMermaid}
              aria-label={copied ? copy.copiedMermaid : copy.copyMermaid}
            >
              {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
              <span>{copied ? copy.copiedMermaid : copy.copyMermaid}</span>
            </button>
          </div>
        </figcaption>

        {spec.kind === 'graph' ? (
          <div className={s.canvasWrap}>
            <GraphSvg
              spec={spec}
              locale={locale}
              idSuffix="inline"
              selectedId={selectedId}
              onSelect={setSelectedId}
              hoveredId={hoveredId}
              onHover={setHoveredId}
              className={s.svg}
            />
          </div>
        ) : (
          <div className={s.seqScroll}>
            <SequenceCanvas
              spec={spec}
              selectedId={selectedId}
              onSelect={(stepId) => setSelectedId(stepId)}
            />
          </div>
        )}

        <InspectorPanel
          node={selectedNode}
          step={selectedStep}
          locale={locale}
          hint={spec.kind === 'graph' ? copy.hintGraph : copy.hintSeq}
          onClear={spec.kind === 'graph' ? () => setSelectedId(null) : undefined}
        />
      </figure>
      {modal}
    </>
  );
}
