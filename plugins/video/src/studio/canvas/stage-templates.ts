import {
  clamp,
  spring,
  type ComputedStageFrame,
  type ReelProject,
} from '../../contracts/index.js';
import {
  MONO_STACK,
  SANS_STACK,
  drawRoundedRect,
  drawWrappedText,
  fillAndStrokeCard,
  fillAndStrokeElevatedCard,
  findLayer,
  resolveAssetImage,
  toRefBox,
  type StageImageCache,
  type StagePalette,
} from './stage-primitives';

export function renderTitleHook(
  ctx: CanvasRenderingContext2D,
  frame: ComputedStageFrame,
  palette: StagePalette,
): void {
  if (frame.scene.template !== 'title-hook') {
    return;
  }
  const p = frame.scene.props;
  const { refWidth: w, refHeight: h, aspect } = frame;
  const isPortrait = aspect === '9:16';

  const badgeLayer = findLayer(frame, 'badge');
  if (badgeLayer && p.badge) {
    const b = toRefBox(badgeLayer.bounds, w, h);
    ctx.font = `600 22px ${MONO_STACK}`;
    const pillW = Math.min(b.w, Math.max(160, ctx.measureText(p.badge).width + 44));
    fillAndStrokeCard(ctx, b.x, b.y, pillW, b.h, b.h / 2, palette.accentSoft, palette.accentLine, 1.5);
    ctx.fillStyle = palette.accentLine;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(p.badge, b.x + 22, b.y + b.h / 2);
  }

  const eyebrowLayer = findLayer(frame, 'eyebrow');
  if (eyebrowLayer && p.eyebrow) {
    const b = toRefBox(eyebrowLayer.bounds, w, h);
    ctx.font = `600 24px ${MONO_STACK}`;
    ctx.fillStyle = palette.accentLine;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(p.eyebrow.toUpperCase(), b.x, b.y + b.h / 2);
  }

  const headLayer = findLayer(frame, 'headline');
  if (headLayer) {
    const b = toRefBox(headLayer.bounds, w, h);
    const fontPx = isPortrait ? 64 : 78;
    ctx.font = `700 ${fontPx}px ${SANS_STACK}`;
    ctx.fillStyle = palette.textPrimary;
    drawWrappedText(ctx, p.headline, b.x, b.y, b.w, Math.round(fontPx * 1.15), 3);
  }

  const subLayer = findLayer(frame, 'subheadline');
  if (subLayer && p.subheadline) {
    const b = toRefBox(subLayer.bounds, w, h);
    const fontPx = isPortrait ? 32 : 36;
    ctx.font = `400 ${fontPx}px ${SANS_STACK}`;
    ctx.fillStyle = palette.textSecondary;
    drawWrappedText(ctx, p.subheadline, b.x, b.y, b.w, Math.round(fontPx * 1.38), 3);
  }

  const cmdLayer = findLayer(frame, 'command');
  if (cmdLayer && p.commandHint) {
    const b = toRefBox(cmdLayer.bounds, w, h);
    fillAndStrokeCard(ctx, b.x, b.y, b.w, b.h, 14, palette.bgElevated, palette.borderHairline, 1.5);
    ctx.font = `500 27px ${MONO_STACK}`;
    ctx.fillStyle = palette.accentLine;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText('$', b.x + 24, b.y + b.h / 2);
    ctx.fillStyle = palette.textPrimary;
    ctx.fillText(p.commandHint, b.x + 54, b.y + b.h / 2, Math.max(40, b.w - 78));
  }
}

type BrowserSpotlightScene = Extract<ComputedStageFrame['scene'], { template: 'browser-spotlight' }>;

function drawBrowserChromeBar(
  ctx: CanvasRenderingContext2D,
  wb: { x: number; y: number; w: number; h: number },
  chromeH: number,
  windowTitle: string,
  urlHint: string | undefined,
  palette: StagePalette,
): void {
  ctx.fillStyle = palette.bgSurface;
  ctx.fillRect(wb.x, wb.y, wb.w, chromeH);
  ctx.strokeStyle = palette.borderHairline;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(wb.x, wb.y + chromeH);
  ctx.lineTo(wb.x + wb.w, wb.y + chromeH);
  ctx.stroke();

  const dotY = wb.y + chromeH / 2;
  [palette.trafficRed, palette.trafficAmber, palette.trafficGreen].forEach((col, idx) => {
    ctx.beginPath();
    ctx.arc(wb.x + 24 + idx * 18, dotY, 5.5, 0, Math.PI * 2);
    ctx.fillStyle = col;
    ctx.fill();
  });

  ctx.font = `500 20px ${SANS_STACK}`;
  ctx.fillStyle = palette.textSecondary;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(windowTitle, wb.x + 88, dotY, Math.max(60, wb.w * 0.42));

  if (urlHint) {
    ctx.font = `500 18px ${MONO_STACK}`;
    const urlW = Math.min(wb.w * 0.42, ctx.measureText(urlHint).width + 30);
    fillAndStrokeCard(
      ctx,
      wb.x + wb.w - urlW - 18,
      dotY - 14,
      urlW,
      28,
      8,
      palette.bgBase,
      palette.borderHairline,
      1,
    );
    ctx.fillStyle = palette.textTertiary;
    ctx.fillText(urlHint, wb.x + wb.w - urlW - 4, dotY, Math.max(30, urlW - 20));
  }
}

function drawBrowserMockElements(
  ctx: CanvasRenderingContext2D,
  elements: NonNullable<BrowserSpotlightScene['props']['mockElements']>,
  vp: { x: number; y: number; w: number; h: number },
  palette: StagePalette,
): void {
  elements.forEach((el) => {
    const ex = vp.x + el.rect.x * vp.w;
    const ey = vp.y + el.rect.y * vp.h;
    const ew = el.rect.w * vp.w;
    const eh = el.rect.h * vp.h;
    const isPrimary = el.emphasis === 'primary';
    const fill = isPrimary
      ? palette.accentSoft
      : el.emphasis === 'muted'
        ? palette.bgBase
        : palette.bgSurface;
    const stroke = isPrimary ? palette.accentLine : palette.borderHairline;
    fillAndStrokeCard(ctx, ex, ey, ew, eh, 10, fill, stroke, 1.5);
    ctx.font = `600 19px ${SANS_STACK}`;
    ctx.fillStyle = isPrimary ? palette.accentLine : palette.textPrimary;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(el.label, ex + 16, ey + eh / 2);
  });
}

function drawDefaultStudioMockup(
  ctx: CanvasRenderingContext2D,
  vp: { x: number; y: number; w: number; h: number },
  palette: StagePalette,
): void {
  const railW = Math.max(44, Math.round(vp.w * 0.055));
  const sideW = Math.round(vp.w * 0.17);
  ctx.fillStyle = palette.bgSurface;
  ctx.fillRect(vp.x, vp.y, railW, vp.h);
  ctx.fillStyle = palette.bgBase;
  ctx.fillRect(vp.x + railW, vp.y, sideW, vp.h);

  ctx.strokeStyle = palette.borderHairline;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(vp.x + railW, vp.y);
  ctx.lineTo(vp.x + railW, vp.y + vp.h);
  ctx.moveTo(vp.x + railW + sideW, vp.y);
  ctx.lineTo(vp.x + railW + sideW, vp.y + vp.h);
  ctx.stroke();

  // Monochrome rail icon pills
  for (let i = 0; i < 5; i += 1) {
    const active = i === 2;
    fillAndStrokeCard(
      ctx,
      vp.x + 10,
      vp.y + 18 + i * 38,
      railW - 20,
      24,
      6,
      active ? palette.accentSoft : palette.bgElevated,
      active ? palette.accentLine : palette.borderHairline,
      1,
    );
  }

  // Secondary nav items
  const navLabels = ['Overview', 'MCP & Agents', 'Workflows', 'Video Studio'];
  navLabels.forEach((lbl, navIdx) => {
    const activeNav = navIdx === 3;
    const ny = vp.y + 20 + navIdx * 38;
    fillAndStrokeCard(
      ctx,
      vp.x + railW + 12,
      ny,
      sideW - 24,
      28,
      6,
      activeNav ? palette.accentSoft : palette.bgSurface,
      activeNav ? palette.accentLine : palette.borderHairline,
      1,
    );
    ctx.font = `500 13px ${SANS_STACK}`;
    ctx.fillStyle = activeNav ? palette.accentLine : palette.textSecondary;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(lbl, vp.x + railW + 22, ny + 14);
  });

  // Main workspace content area: 3 KPI cards + live activity panel
  const contentX = vp.x + railW + sideW + 24;
  const contentW = Math.max(120, vp.w - railW - sideW - 48);
  const gap = 14;
  const kpiW = (contentW - gap * 2) / 3;
  const kpiH = Math.min(86, vp.h * 0.22);
  const metrics = [
    { label: 'MCP LATENCY', val: '14 ms', col: palette.successDot },
    { label: 'ACTIVE REELS', val: '12 · 60 fps', col: palette.accentLine },
    { label: 'FRAME CHECKS', val: '100% clean', col: palette.successDot },
  ];
  metrics.forEach((m, idx) => {
    const kx = contentX + idx * (kpiW + gap);
    const ky = vp.y + 22;
    fillAndStrokeCard(ctx, kx, ky, kpiW, kpiH, 10, palette.bgElevated, palette.borderHairline, 1);
    ctx.font = `600 11px ${MONO_STACK}`;
    ctx.fillStyle = palette.textTertiary;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(m.label, kx + 14, ky + 14);
    ctx.font = `700 21px ${MONO_STACK}`;
    ctx.fillStyle = palette.textPrimary;
    ctx.fillText(m.val, kx + 14, ky + 36);
    ctx.fillStyle = m.col;
    ctx.fillRect(kx + 14, ky + kpiH - 12, Math.max(24, kpiW * 0.45), 3);
  });

  // Primary Studio Timeline / Code panel below KPIs
  const panelY = vp.y + 36 + kpiH;
  const panelH = Math.max(70, vp.h - kpiH - 58);
  fillAndStrokeCard(ctx, contentX, panelY, contentW, panelH, 12, palette.bgElevated, palette.borderHairline, 1.2);
  const trackColors = [palette.accentSoft, palette.successSoft, palette.bgSurface];
  const trackBorders = [palette.accentLine, palette.successDot, palette.borderHairline];
  for (let row = 0; row < 3; row += 1) {
    const ry = panelY + 18 + row * 34;
    if (ry + 24 < panelY + panelH) {
      fillAndStrokeCard(
        ctx,
        contentX + 18,
        ry,
        contentW * (row === 0 ? 0.88 : row === 1 ? 0.72 : 0.92),
        22,
        6,
        trackColors[row] ?? palette.bgSurface,
        trackBorders[row] ?? palette.borderHairline,
        1,
      );
    }
  }
}

function drawBrowserViewportBody(
  ctx: CanvasRenderingContext2D,
  project: ReelProject,
  p: BrowserSpotlightScene['props'],
  vp: { x: number; y: number; w: number; h: number },
  localFrame: number,
  palette: StagePalette,
  imageCache?: StageImageCache,
  onAssetLoaded?: () => void,
): void {
  ctx.save();
  ctx.beginPath();
  ctx.rect(vp.x, vp.y, vp.w, vp.h);
  ctx.clip();

  const zoomSpring = spring(localFrame, project.fps, Math.round(project.fps * 0.14));
  const targetZoom = p.focusRect ? Math.min(1.18, p.zoomScale) : 1;
  const zoom = 1 + (targetZoom - 1) * clamp(zoomSpring, 0, 1.02);
  const focusNormX = p.focusRect ? clamp(p.focusRect.x + p.focusRect.w / 2, 0.25, 0.75) : 0.5;
  const focusNormY = p.focusRect ? clamp(p.focusRect.y + p.focusRect.h / 2, 0.28, 0.72) : 0.5;
  const rawTx = vp.w * 0.5 - vp.w * focusNormX * zoom;
  const rawTy = vp.h * 0.5 - vp.h * focusNormY * zoom;
  const clampedTx = clamp(rawTx, vp.w * (1 - zoom), 0);
  const clampedTy = clamp(rawTy, vp.h * (1 - zoom), 0);

  ctx.translate(vp.x + clampedTx, vp.y + clampedTy);
  ctx.scale(zoom, zoom);
  ctx.translate(-vp.x, -vp.y);

  const { image } = resolveAssetImage(project, p.assetId, imageCache, onAssetLoaded);
  if (image && image.naturalWidth > 0 && image.naturalHeight > 0) {
    const scale = Math.max(vp.w / image.naturalWidth, vp.h / image.naturalHeight);
    const drawW = image.naturalWidth * scale;
    const drawH = image.naturalHeight * scale;
    ctx.drawImage(image, vp.x + (vp.w - drawW) / 2, vp.y + (vp.h - drawH) / 2, drawW, drawH);
  } else if (p.mockElements && p.mockElements.length > 0) {
    drawBrowserMockElements(ctx, p.mockElements, vp, palette);
  } else {
    drawDefaultStudioMockup(ctx, vp, palette);
  }

  if (p.focusRect) {
    const fx = vp.x + p.focusRect.x * vp.w;
    const fy = vp.y + p.focusRect.y * vp.h;
    const fw = p.focusRect.w * vp.w;
    const fh = p.focusRect.h * vp.h;

    // Screen Studio style ambient spotlight mask outside focusRect
    ctx.save();
    ctx.beginPath();
    ctx.rect(vp.x - vp.w, vp.y - vp.h, vp.w * 3, vp.h * 3);
    drawRoundedRect(ctx, fx, fy, fw, fh, 12);
    ctx.fillStyle = palette.spotlightDimMask;
    ctx.fill('evenodd');
    ctx.restore();

    drawRoundedRect(ctx, fx, fy, fw, fh, 12);
    ctx.lineWidth = 2.4;
    ctx.strokeStyle = palette.accentLine;
    ctx.stroke();
  }

  ctx.restore();
}

export function renderBrowserSpotlight(
  ctx: CanvasRenderingContext2D,
  project: ReelProject,
  frame: ComputedStageFrame,
  palette: StagePalette,
  imageCache?: StageImageCache,
  onAssetLoaded?: () => void,
): void {
  if (frame.scene.template !== 'browser-spotlight') {
    return;
  }
  const p = frame.scene.props;
  const { refWidth: w, refHeight: h, aspect, localTimeMs } = frame;
  const isPortrait = aspect === '9:16';
  const localFrame = Math.round((localTimeMs / 1000) * project.fps);

  const winLayer = findLayer(frame, 'window');
  if (winLayer) {
    const wb = toRefBox(winLayer.bounds, w, h);
    const chromeH = Math.max(44, wb.h * 0.09);
    fillAndStrokeElevatedCard(ctx, wb.x, wb.y, wb.w, wb.h, 18, palette, palette.borderStrong, 1.5);

    ctx.save();
    drawRoundedRect(ctx, wb.x, wb.y, wb.w, wb.h, 18);
    ctx.clip();
    drawBrowserChromeBar(ctx, wb, chromeH, p.windowTitle, p.urlHint, palette);
    drawBrowserViewportBody(
      ctx,
      project,
      p,
      { x: wb.x, y: wb.y + chromeH, w: wb.w, h: Math.max(40, wb.h - chromeH) },
      localFrame,
      palette,
      imageCache,
      onAssetLoaded,
    );
    ctx.restore();
  }

  const calloutLayer = findLayer(frame, 'callout');
  if (calloutLayer) {
    const cb = toRefBox(calloutLayer.bounds, w, h);
    ctx.save();
    ctx.globalAlpha = clamp(calloutLayer.opacity, 0, 1);
    fillAndStrokeElevatedCard(ctx, cb.x, cb.y, cb.w, cb.h, 16, palette, palette.accentLine, 1.8);

    // Precision left accent pill bar inside callout
    drawRoundedRect(ctx, cb.x + 16, cb.y + 22, 4, Math.max(24, cb.h - 44), 2);
    ctx.fillStyle = palette.accentLine;
    ctx.fill();

    const titlePx = isPortrait ? 29 : 31;
    ctx.font = `700 ${titlePx}px ${SANS_STACK}`;
    ctx.fillStyle = palette.textPrimary;
    const used = drawWrappedText(ctx, p.calloutTitle, cb.x + 32, cb.y + 24, cb.w - 56, Math.round(titlePx * 1.24), 2);

    if (p.calloutBody) {
      const bodyPx = isPortrait ? 23 : 24;
      ctx.font = `400 ${bodyPx}px ${SANS_STACK}`;
      ctx.fillStyle = palette.textSecondary;
      drawWrappedText(
        ctx,
        p.calloutBody,
        cb.x + 32,
        cb.y + 32 + used * Math.round(titlePx * 1.24),
        cb.w - 56,
        Math.round(bodyPx * 1.38),
        4,
      );
    }
    ctx.restore();
  }
}

export function renderTerminalTyping(
  ctx: CanvasRenderingContext2D,
  frame: ComputedStageFrame,
  palette: StagePalette,
): void {
  if (frame.scene.template !== 'terminal-typing') {
    return;
  }
  const p = frame.scene.props;
  const { refWidth: w, refHeight: h, aspect, localTimeMs } = frame;
  const isPortrait = aspect === '9:16';

  const termLayer = findLayer(frame, 'terminal');
  if (!termLayer) {
    return;
  }
  const tb = toRefBox(termLayer.bounds, w, h);
  const headerH = 50;

  fillAndStrokeElevatedCard(ctx, tb.x, tb.y, tb.w, tb.h, 18, palette, palette.borderStrong, 1.5);

  ctx.save();
  drawRoundedRect(ctx, tb.x, tb.y, tb.w, tb.h, 18);
  ctx.clip();

  ctx.fillStyle = palette.bgSurface;
  ctx.fillRect(tb.x, tb.y, tb.w, headerH);
  [palette.trafficRed, palette.trafficAmber, palette.trafficGreen].forEach((col, idx) => {
    ctx.beginPath();
    ctx.arc(tb.x + 24 + idx * 18, tb.y + headerH / 2, 5.5, 0, Math.PI * 2);
    ctx.fillStyle = col;
    ctx.fill();
  });

  ctx.font = `500 20px ${MONO_STACK}`;
  ctx.fillStyle = palette.textSecondary;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(p.title, tb.x + tb.w / 2, tb.y + headerH / 2);

  const fontPx = isPortrait ? 26 : 30;
  const lineH = Math.round(fontPx * 1.56);
  const startX = tb.x + 32;
  const startY = tb.y + headerH + 30;

  const typedChars = clamp(Math.floor((localTimeMs - 140) / 38), 0, p.command.length);
  const visibleCmd = p.command.slice(0, typedChars);
  const typingDoneMs = 140 + p.command.length * 38;

  ctx.font = `600 ${fontPx}px ${MONO_STACK}`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillStyle = palette.successDot;
  ctx.fillText(p.promptSymbol, startX, startY);

  const cmdX = startX + ctx.measureText(`${p.promptSymbol} `).width;
  ctx.fillStyle = palette.textPrimary;
  ctx.fillText(visibleCmd, cmdX, startY);

  if (localTimeMs < typingDoneMs + 320 || Math.floor(localTimeMs / 460) % 2 === 0) {
    const cursorX = cmdX + ctx.measureText(visibleCmd).width + 4;
    ctx.fillStyle = palette.accentLine;
    ctx.fillRect(cursorX, startY + 2, 13, fontPx);
  }

  p.outputLines.forEach((line, idx) => {
    const revealAt = typingDoneMs + 240 + idx * 280;
    if (localTimeMs < revealAt) {
      return;
    }
    const rowY = startY + (idx + 1.35) * lineH;
    const isHighlighted = p.highlightLine === idx;
    if (isHighlighted) {
      fillAndStrokeCard(
        ctx,
        tb.x + 18,
        rowY - 6,
        tb.w - 36,
        lineH - 4,
        8,
        palette.successSoft,
        palette.successDot,
        1,
      );
    }
    ctx.font = `500 ${Math.round(fontPx * 0.92)}px ${MONO_STACK}`;
    ctx.fillStyle = isHighlighted ? palette.successDot : palette.textSecondary;
    ctx.fillText(line, startX, rowY);
  });

  ctx.restore();
}

export function renderCodeDiff(
  ctx: CanvasRenderingContext2D,
  frame: ComputedStageFrame,
  palette: StagePalette,
): void {
  if (frame.scene.template !== 'code-diff') {
    return;
  }
  const p = frame.scene.props;
  const { refWidth: w, refHeight: h, aspect } = frame;
  const isPortrait = aspect === '9:16';

  const diffLayer = findLayer(frame, 'diff');
  if (diffLayer) {
    const cb = toRefBox(diffLayer.bounds, w, h);
    const headerH = 48;
    fillAndStrokeCard(ctx, cb.x, cb.y, cb.w, cb.h, 16, palette.bgElevated, palette.borderStrong, 1.5);

    ctx.save();
    drawRoundedRect(ctx, cb.x, cb.y, cb.w, cb.h, 16);
    ctx.clip();

    ctx.fillStyle = palette.bgSurface;
    ctx.fillRect(cb.x, cb.y, cb.w, headerH);
    ctx.font = `500 20px ${MONO_STACK}`;
    ctx.fillStyle = palette.textSecondary;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(p.filePath, cb.x + 22, cb.y + headerH / 2, Math.max(60, cb.w - 44));

    const fontPx = isPortrait ? 22 : 25;
    const lineH = Math.round(fontPx * 1.46);
    p.lines.forEach((line, idx) => {
      const rowY = cb.y + headerH + 16 + idx * lineH;
      if (rowY + lineH > cb.y + cb.h) {
        return;
      }
      if (line.kind === 'add') {
        ctx.fillStyle = palette.successSoft;
        ctx.fillRect(cb.x + 2, rowY - 3, cb.w - 4, lineH - 2);
      } else if (line.kind === 'del') {
        ctx.fillStyle = palette.errorSoft;
        ctx.fillRect(cb.x + 2, rowY - 3, cb.w - 4, lineH - 2);
      }
      const prefix = line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' ';
      ctx.font = `500 ${fontPx}px ${MONO_STACK}`;
      ctx.textBaseline = 'top';
      ctx.fillStyle = palette.textTertiary;
      ctx.fillText(String(idx + 1).padStart(2, ' '), cb.x + 18, rowY);
      ctx.fillStyle = line.kind === 'add'
        ? palette.successDot
        : line.kind === 'del'
          ? palette.errorDot
          : palette.textSecondary;
      ctx.fillText(`${prefix} ${line.text}`, cb.x + 64, rowY);
    });

    ctx.restore();
  }

  const calloutLayer = findLayer(frame, 'callout');
  if (calloutLayer && p.callout) {
    const ob = toRefBox(calloutLayer.bounds, w, h);
    fillAndStrokeCard(ctx, ob.x, ob.y, ob.w, ob.h, 16, palette.bgElevated, palette.accentLine, 1.5);
    ctx.font = `600 27px ${SANS_STACK}`;
    ctx.fillStyle = palette.textPrimary;
    drawWrappedText(ctx, p.callout, ob.x + 22, ob.y + 22, ob.w - 44, 36, 5);
  }
}

export function renderFeatureBento(
  ctx: CanvasRenderingContext2D,
  frame: ComputedStageFrame,
  palette: StagePalette,
): void {
  if (frame.scene.template !== 'feature-bento') {
    return;
  }
  const p = frame.scene.props;
  const { refWidth: w, refHeight: h, aspect } = frame;
  const isPortrait = aspect === '9:16';

  const headLayer = findLayer(frame, 'heading');
  if (headLayer) {
    const hb = toRefBox(headLayer.bounds, w, h);
    const fontPx = isPortrait ? 44 : 52;
    ctx.font = `700 ${fontPx}px ${SANS_STACK}`;
    ctx.fillStyle = palette.textPrimary;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(p.heading, hb.x, hb.y);
    if (p.subheading) {
      ctx.font = `400 26px ${SANS_STACK}`;
      ctx.fillStyle = palette.textSecondary;
      ctx.fillText(p.subheading, hb.x, hb.y + fontPx + 10);
    }
  }

  p.items.forEach((item) => {
    const cardLayer = findLayer(frame, `bento-${item.id}`);
    if (!cardLayer) {
      return;
    }
    const cb = toRefBox(cardLayer.bounds, w, h);
    ctx.save();
    ctx.globalAlpha = clamp(cardLayer.opacity, 0, 1);
    fillAndStrokeCard(ctx, cb.x, cb.y, cb.w, cb.h, 16, palette.bgElevated, palette.borderHairline, 1.5);

    const dotColor = item.status === 'success'
      ? palette.successDot
      : item.status === 'warning'
        ? palette.warningDot
        : palette.accentLine;

    ctx.beginPath();
    ctx.arc(cb.x + 28, cb.y + 34, 6, 0, Math.PI * 2);
    ctx.fillStyle = dotColor;
    ctx.fill();

    ctx.font = `700 30px ${SANS_STACK}`;
    ctx.fillStyle = palette.textPrimary;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(item.title, cb.x + 46, cb.y + 34);

    if (item.metric) {
      ctx.font = `700 30px ${MONO_STACK}`;
      ctx.fillStyle = dotColor;
      ctx.textAlign = 'right';
      ctx.fillText(item.metric, cb.x + cb.w - 24, cb.y + 34);
    }

    ctx.font = `400 25px ${SANS_STACK}`;
    ctx.fillStyle = palette.textSecondary;
    drawWrappedText(ctx, item.body, cb.x + 24, cb.y + 68, cb.w - 48, 34, 3);
    ctx.restore();
  });
}

