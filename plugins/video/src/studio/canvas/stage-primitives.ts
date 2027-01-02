import {
  clamp,
  type AssetRecord,
  type ComputedLayerBox,
  type ComputedStageFrame,
  type NormalizedRect,
  type PrimitiveNodeSchema,
  type ReelProject,
  type ThemeMode,
} from '../../contracts/index.js';
import type { z } from 'zod';

type PrimitiveNode = z.infer<typeof PrimitiveNodeSchema>;

export interface StagePalette {
  bgBase: string;
  bgElevated: string;
  bgSurface: string;
  bgSubtle: string;
  bgSpotlightGlow: string;
  bgRimGlow: string;
  windowShadow: string;
  specularRim: string;
  spotlightDimMask: string;
  gridLine: string;
  borderHairline: string;
  borderStrong: string;
  textPrimary: string;
  textSecondary: string;
  textTertiary: string;
  textInverse: string;
  inverseFill: string;
  accentLine: string;
  accentSoft: string;
  successDot: string;
  successSoft: string;
  warningDot: string;
  warningSoft: string;
  errorDot: string;
  errorSoft: string;
  captionBg: string;
  captionBorder: string;
  captionText: string;
  trafficRed: string;
  trafficAmber: string;
  trafficGreen: string;
}

export const OBSIDIAN_PALETTE: StagePalette = {
  bgBase: 'rgb(9, 11, 15)',
  bgElevated: 'rgb(16, 19, 26)',
  bgSurface: 'rgb(22, 26, 35)',
  bgSubtle: 'rgb(29, 34, 46)',
  bgSpotlightGlow: 'rgba(96, 165, 250, 0.16)',
  bgRimGlow: 'rgba(129, 140, 248, 0.10)',
  windowShadow: 'rgba(0, 0, 0, 0.52)',
  specularRim: 'rgba(255, 255, 255, 0.16)',
  spotlightDimMask: 'rgba(6, 8, 12, 0.36)',
  gridLine: 'rgba(255, 255, 255, 0.032)',
  borderHairline: 'rgba(255, 255, 255, 0.11)',
  borderStrong: 'rgba(255, 255, 255, 0.22)',
  textPrimary: 'rgb(245, 247, 250)',
  textSecondary: 'rgb(168, 177, 194)',
  textTertiary: 'rgb(115, 125, 145)',
  textInverse: 'rgb(11, 13, 17)',
  inverseFill: 'rgb(245, 247, 250)',
  accentLine: 'rgb(96, 165, 250)',
  accentSoft: 'rgba(96, 165, 250, 0.16)',
  successDot: 'rgb(52, 211, 153)',
  successSoft: 'rgba(52, 211, 153, 0.15)',
  warningDot: 'rgb(251, 191, 36)',
  warningSoft: 'rgba(251, 191, 36, 0.15)',
  errorDot: 'rgb(248, 113, 113)',
  errorSoft: 'rgba(248, 113, 113, 0.16)',
  captionBg: 'rgba(10, 12, 18, 0.88)',
  captionBorder: 'rgba(255, 255, 255, 0.18)',
  captionText: 'rgb(248, 250, 252)',
  trafficRed: 'rgba(248, 113, 113, 0.82)',
  trafficAmber: 'rgba(251, 191, 36, 0.82)',
  trafficGreen: 'rgba(52, 211, 153, 0.82)',
};

export const PAPER_PALETTE: StagePalette = {
  bgBase: 'rgb(245, 247, 250)',
  bgElevated: 'rgb(255, 255, 255)',
  bgSurface: 'rgb(241, 245, 249)',
  bgSubtle: 'rgb(226, 232, 240)',
  bgSpotlightGlow: 'rgba(37, 99, 235, 0.10)',
  bgRimGlow: 'rgba(99, 102, 241, 0.07)',
  windowShadow: 'rgba(15, 23, 42, 0.16)',
  specularRim: 'rgba(255, 255, 255, 0.92)',
  spotlightDimMask: 'rgba(15, 23, 42, 0.11)',
  gridLine: 'rgba(15, 23, 42, 0.038)',
  borderHairline: 'rgba(15, 23, 42, 0.10)',
  borderStrong: 'rgba(15, 23, 42, 0.18)',
  textPrimary: 'rgb(15, 23, 42)',
  textSecondary: 'rgb(71, 85, 105)',
  textTertiary: 'rgb(100, 116, 139)',
  textInverse: 'rgb(255, 255, 255)',
  inverseFill: 'rgb(15, 23, 42)',
  accentLine: 'rgb(37, 99, 235)',
  accentSoft: 'rgba(37, 99, 235, 0.12)',
  successDot: 'rgb(16, 185, 129)',
  successSoft: 'rgba(16, 185, 129, 0.13)',
  warningDot: 'rgb(217, 119, 6)',
  warningSoft: 'rgba(217, 119, 6, 0.13)',
  errorDot: 'rgb(220, 38, 38)',
  errorSoft: 'rgba(220, 38, 38, 0.13)',
  captionBg: 'rgba(15, 23, 42, 0.90)',
  captionBorder: 'rgba(255, 255, 255, 0.18)',
  captionText: 'rgb(248, 250, 252)',
  trafficRed: 'rgba(239, 68, 68, 0.82)',
  trafficAmber: 'rgba(245, 158, 11, 0.82)',
  trafficGreen: 'rgba(16, 185, 129, 0.82)',
};

export const SANS_STACK = '-apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif';
export const MONO_STACK = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';

export interface StageImageEntry {
  status: 'loading' | 'ready' | 'error';
  image?: HTMLImageElement;
}

export type StageImageCache = Map<string, StageImageEntry>;

const SHARED_IMAGE_CACHE_MAX = 48;
export const sharedStageImageCache: StageImageCache = new Map();

function setBoundedCacheEntry(cache: StageImageCache, key: string, entry: StageImageEntry): void {
  if (cache.has(key)) {
    cache.delete(key);
  }
  cache.set(key, entry);
  if (cache.size > SHARED_IMAGE_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) {
      cache.delete(oldest);
    }
  }
}

export function getPalette(theme: ThemeMode): StagePalette {
  return theme === 'paper' ? PAPER_PALETTE : OBSIDIAN_PALETTE;
}

export function resolveAssetImage(
  project: ReelProject,
  assetId: string | undefined,
  cache: StageImageCache | undefined,
  onAssetLoaded?: () => void,
): { asset?: AssetRecord; image?: HTMLImageElement } {
  if (!assetId) {
    return {};
  }
  const asset = project.assets.find((a) => a.id === assetId && a.kind === 'image');
  if (!asset || !asset.dataUrl || !cache) {
    return { asset };
  }
  const key = `${asset.id}:${asset.sha256}`;
  const existing = cache.get(key);
  if (existing) {
    return { asset, image: existing.status === 'ready' ? existing.image : undefined };
  }
  if (typeof Image === 'undefined') {
    return { asset };
  }
  const img = new Image();
  setBoundedCacheEntry(cache, key, { status: 'loading', image: img });
  img.onload = () => {
    setBoundedCacheEntry(cache, key, { status: 'ready', image: img });
    onAssetLoaded?.();
  };
  img.onerror = () => {
    setBoundedCacheEntry(cache, key, { status: 'error' });
  };
  img.src = asset.dataUrl;
  return { asset };
}

export function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

export function fillAndStrokeElevatedCard(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  palette: StagePalette,
  stroke = palette.borderStrong,
  lineWidth = 1.5,
): void {
  ctx.save();
  ctx.shadowColor = palette.windowShadow;
  ctx.shadowBlur = 40;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 18;
  drawRoundedRect(ctx, x, y, w, h, r);
  ctx.fillStyle = palette.bgElevated;
  ctx.fill();
  ctx.restore();

  drawRoundedRect(ctx, x, y, w, h, r);
  ctx.lineWidth = lineWidth;
  ctx.strokeStyle = stroke;
  ctx.stroke();

  // Top 1px specular rim highlight
  ctx.save();
  drawRoundedRect(ctx, x + 1, y + 1, Math.max(4, w - 2), Math.max(4, r * 1.4), Math.max(2, r - 1));
  ctx.clip();
  ctx.strokeStyle = palette.specularRim;
  ctx.lineWidth = 1.25;
  ctx.beginPath();
  ctx.moveTo(x + r * 0.5, y + 1.2);
  ctx.lineTo(x + w - r * 0.5, y + 1.2);
  ctx.stroke();
  ctx.restore();
}

export function fillAndStrokeCard(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  fill: string,
  stroke: string,
  lineWidth = 1.5,
): void {
  drawRoundedRect(ctx, x, y, w, h, r);
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.lineWidth = lineWidth;
  ctx.strokeStyle = stroke;
  ctx.stroke();
}

export function wrapTextLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number,
): string[] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) {
    return [];
  }
  const lines: string[] = [];
  let current = '';

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (ctx.measureText(candidate).width <= maxWidth || !current) {
      current = candidate;
    } else {
      lines.push(current);
      current = word;
      if (lines.length >= maxLines) {
        break;
      }
    }
  }
  if (current && lines.length < maxLines) {
    lines.push(current);
  }
  return lines;
}

export function drawWrappedText(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  maxWidth: number,
  lineHeight: number,
  maxLines: number,
  align: CanvasTextAlign = 'left',
): number {
  const lines = wrapTextLines(ctx, text, Math.max(40, maxWidth), maxLines);
  ctx.textAlign = align;
  ctx.textBaseline = 'top';
  lines.forEach((line, idx) => {
    ctx.fillText(line, x, y + idx * lineHeight);
  });
  return lines.length;
}

export function toRefBox(rect: NormalizedRect, refW: number, refH: number) {
  return {
    x: rect.x * refW,
    y: rect.y * refH,
    w: rect.w * refW,
    h: rect.h * refH,
  };
}

export function findLayer(frame: ComputedStageFrame, suffix: string): ComputedLayerBox | undefined {
  const targetId = `${frame.scene.id}:${suffix}`;
  return frame.layers.find((l) => l.id === targetId);
}

export function drawStageBackdrop(
  ctx: CanvasRenderingContext2D,
  frame: ComputedStageFrame,
  palette: StagePalette,
): void {
  const { refWidth: w, refHeight: h } = frame;
  ctx.fillStyle = palette.bgBase;
  ctx.fillRect(0, 0, w, h);

  const keyGlow = ctx.createRadialGradient(w * 0.28, h * 0.18, 36, w * 0.28, h * 0.18, Math.max(w, h) * 0.72);
  keyGlow.addColorStop(0, palette.bgSpotlightGlow);
  keyGlow.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = keyGlow;
  ctx.fillRect(0, 0, w, h);

  const rimGlow = ctx.createRadialGradient(w * 0.82, h * 0.84, 36, w * 0.82, h * 0.84, Math.max(w, h) * 0.6);
  rimGlow.addColorStop(0, palette.bgRimGlow);
  rimGlow.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = rimGlow;
  ctx.fillRect(0, 0, w, h);

  const step = frame.aspect === '9:16' ? 68 : 88;
  ctx.strokeStyle = palette.gridLine;
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let gx = step; gx < w; gx += step) {
    ctx.moveTo(gx, 0);
    ctx.lineTo(gx, h);
  }
  for (let gy = step; gy < h; gy += step) {
    ctx.moveTo(0, gy);
    ctx.lineTo(w, gy);
  }
  ctx.stroke();

  // Subtle architectural corner safe-zone crop marks
  const insetX = Math.round(w * 0.032);
  const insetY = Math.round(h * 0.04);
  const arm = 16;
  ctx.strokeStyle = palette.borderHairline;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(insetX, insetY + arm);
  ctx.lineTo(insetX, insetY);
  ctx.lineTo(insetX + arm, insetY);
  ctx.moveTo(w - insetX - arm, insetY);
  ctx.lineTo(w - insetX, insetY);
  ctx.lineTo(w - insetX, insetY + arm);
  ctx.moveTo(insetX, h - insetY - arm);
  ctx.lineTo(insetX, h - insetY);
  ctx.lineTo(insetX + arm, h - insetY);
  ctx.moveTo(w - insetX - arm, h - insetY);
  ctx.lineTo(w - insetX, h - insetY);
  ctx.lineTo(w - insetX, h - insetY - arm);
  ctx.stroke();
}

function resolveToneColors(
  tone: 'neutral' | 'success' | 'warning',
  palette: StagePalette,
): { col: string; bg: string } {
  if (tone === 'success') {
    return { col: palette.successDot, bg: palette.successSoft };
  }
  if (tone === 'warning') {
    return { col: palette.warningDot, bg: palette.warningSoft };
  }
  return { col: palette.accentLine, bg: palette.accentSoft };
}

function drawBadgePrimitive(
  ctx: CanvasRenderingContext2D,
  node: Extract<PrimitiveNode, { kind: 'badge' }>,
  box: { x: number; y: number; w: number; h: number },
  palette: StagePalette,
): void {
  const { col, bg } = resolveToneColors(node.tone, palette);
  ctx.font = `600 22px ${MONO_STACK}`;
  const pillW = Math.min(box.w, Math.max(150, ctx.measureText(node.text).width + 40));
  const pillH = Math.min(box.h, 52);
  fillAndStrokeCard(ctx, box.x, box.y, pillW, pillH, pillH / 2, bg, col, 1.5);
  ctx.fillStyle = col;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(node.text, box.x + 20, box.y + pillH / 2);
}

function drawTextPrimitive(
  ctx: CanvasRenderingContext2D,
  node: Extract<PrimitiveNode, { kind: 'text' }>,
  box: { x: number; y: number; w: number; h: number },
  palette: StagePalette,
): void {
  const fontPx = node.role === 'headline' ? 46 : node.role === 'subheadline' ? 34 : 26;
  const stack = node.role === 'mono' ? MONO_STACK : SANS_STACK;
  const weight = node.role === 'headline' ? '700' : node.role === 'subheadline' ? '600' : '400';
  ctx.font = `${weight} ${fontPx}px ${stack}`;
  ctx.fillStyle = node.role === 'body' ? palette.textSecondary : palette.textPrimary;
  drawWrappedText(ctx, node.text, box.x, box.y + 6, box.w, Math.round(fontPx * 1.3), 3);
}

function drawCardPrimitive(
  ctx: CanvasRenderingContext2D,
  node: Extract<PrimitiveNode, { kind: 'card' }>,
  box: { x: number; y: number; w: number; h: number },
  palette: StagePalette,
): void {
  fillAndStrokeCard(ctx, box.x, box.y, box.w, box.h, 14, palette.bgElevated, palette.borderHairline, 1.5);
  ctx.font = `700 28px ${SANS_STACK}`;
  ctx.fillStyle = palette.textPrimary;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillText(node.title, box.x + 22, box.y + 18);
  if (node.metric) {
    ctx.font = `700 28px ${MONO_STACK}`;
    ctx.fillStyle = palette.accentLine;
    ctx.textAlign = 'right';
    ctx.fillText(node.metric, box.x + box.w - 22, box.y + 18);
  }
  if (node.body) {
    ctx.font = `400 23px ${SANS_STACK}`;
    ctx.fillStyle = palette.textSecondary;
    drawWrappedText(ctx, node.body, box.x + 22, box.y + 56, box.w - 44, 30, 3);
  }
}

function drawCodePrimitive(
  ctx: CanvasRenderingContext2D,
  node: Extract<PrimitiveNode, { kind: 'code' }>,
  box: { x: number; y: number; w: number; h: number },
  palette: StagePalette,
): void {
  fillAndStrokeCard(ctx, box.x, box.y, box.w, box.h, 14, palette.bgElevated, palette.borderStrong, 1.5);
  let offsetY = box.y + 16;
  if (node.title) {
    ctx.font = `600 18px ${MONO_STACK}`;
    ctx.fillStyle = palette.textTertiary;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(node.title, box.x + 20, offsetY);
    offsetY += 26;
  }
  ctx.font = `500 22px ${MONO_STACK}`;
  ctx.fillStyle = palette.textPrimary;
  node.lines.forEach((line, idx) => {
    const ly = offsetY + idx * 30;
    if (ly + 24 <= box.y + box.h) {
      ctx.fillText(line, box.x + 20, ly);
    }
  });
}

function drawImagePrimitive(
  ctx: CanvasRenderingContext2D,
  project: ReelProject,
  node: Extract<PrimitiveNode, { kind: 'image' }>,
  box: { x: number; y: number; w: number; h: number },
  palette: StagePalette,
  imageCache?: StageImageCache,
  onAssetLoaded?: () => void,
): void {
  fillAndStrokeCard(ctx, box.x, box.y, box.w, box.h, 14, palette.bgElevated, palette.borderHairline, 1.5);
  const { asset, image } = resolveAssetImage(project, node.assetId, imageCache, onAssetLoaded);
  if (image && image.naturalWidth > 0 && image.naturalHeight > 0) {
    ctx.save();
    drawRoundedRect(ctx, box.x + 2, box.y + 2, box.w - 4, box.h - 4, 12);
    ctx.clip();
    const scale = Math.min(box.w / image.naturalWidth, box.h / image.naturalHeight);
    const dw = image.naturalWidth * scale;
    const dh = image.naturalHeight * scale;
    ctx.drawImage(image, box.x + (box.w - dw) / 2, box.y + (box.h - dh) / 2, dw, dh);
    ctx.restore();
    return;
  }
  ctx.font = `500 22px ${MONO_STACK}`;
  ctx.fillStyle = palette.textSecondary;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(node.caption ?? asset?.label ?? node.assetId, box.x + box.w / 2, box.y + box.h / 2);
}

export function renderComposedPrimitives(
  ctx: CanvasRenderingContext2D,
  project: ReelProject,
  frame: ComputedStageFrame,
  palette: StagePalette,
  imageCache?: StageImageCache,
  onAssetLoaded?: () => void,
): void {
  if (frame.scene.template !== 'composed-primitives') {
    return;
  }
  const p = frame.scene.props;
  const { refWidth: w, refHeight: h } = frame;

  const headLayer = findLayer(frame, 'heading');
  if (headLayer && p.heading) {
    const hb = toRefBox(headLayer.bounds, w, h);
    ctx.font = `700 46px ${SANS_STACK}`;
    ctx.fillStyle = palette.textPrimary;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(p.heading, hb.x, hb.y);
  }

  p.nodes.forEach((node) => {
    const layer = findLayer(frame, `node-${node.id}`);
    if (!layer) {
      return;
    }
    const nb = toRefBox(layer.bounds, w, h);
    switch (node.kind) {
      case 'badge':
        drawBadgePrimitive(ctx, node, nb, palette);
        break;
      case 'text':
        drawTextPrimitive(ctx, node, nb, palette);
        break;
      case 'card':
        drawCardPrimitive(ctx, node, nb, palette);
        break;
      case 'code':
        drawCodePrimitive(ctx, node, nb, palette);
        break;
      case 'image':
        drawImagePrimitive(ctx, project, node, nb, palette, imageCache, onAssetLoaded);
        break;
    }
  });
}

export function renderCaptionPill(
  ctx: CanvasRenderingContext2D,
  frame: ComputedStageFrame,
  palette: StagePalette,
): void {
  const cap = frame.captionLayer;
  if (!cap || !cap.text) {
    return;
  }
  const { refWidth: w, refHeight: h, aspect } = frame;
  const cb = toRefBox(cap.bounds, w, h);
  const fontPx = aspect === '9:16' ? 27 : 29;
  const pillW = clamp(cb.w, 60, w);

  ctx.save();
  ctx.shadowColor = 'rgba(0, 0, 0, 0.38)';
  ctx.shadowBlur = 26;
  ctx.shadowOffsetY = 10;
  drawRoundedRect(ctx, cb.x, cb.y, pillW, cb.h, 16);
  ctx.fillStyle = palette.captionBg;
  ctx.fill();
  ctx.restore();

  drawRoundedRect(ctx, cb.x, cb.y, pillW, cb.h, 16);
  ctx.lineWidth = 1.25;
  ctx.strokeStyle = palette.captionBorder;
  ctx.stroke();

  ctx.font = `600 ${fontPx}px ${SANS_STACK}`;
  ctx.fillStyle = palette.captionText;
  const lines = wrapTextLines(ctx, cap.text, pillW - 52, 2);
  const lineH = Math.round(fontPx * 1.32);
  const totalH = lines.length * lineH;
  const startY = cb.y + (cb.h - totalH) / 2;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  lines.forEach((line, idx) => {
    ctx.fillText(line, cb.x + pillW / 2, startY + idx * lineH);
  });
}

export function renderOutroCta(
  ctx: CanvasRenderingContext2D,
  frame: ComputedStageFrame,
  palette: StagePalette,
): void {
  if (frame.scene.template !== 'outro-cta') {
    return;
  }
  const p = frame.scene.props;
  const { refWidth: w, refHeight: h, aspect } = frame;
  const isPortrait = aspect === '9:16';

  const headLayer = findLayer(frame, 'headline');
  if (headLayer) {
    const hb = toRefBox(headLayer.bounds, w, h);
    if (p.versionBadge) {
      ctx.font = `600 22px ${MONO_STACK}`;
      ctx.fillStyle = palette.accentLine;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'bottom';
      ctx.fillText(p.versionBadge, hb.x, hb.y - 14);
    }
    const fontPx = isPortrait ? 56 : 68;
    ctx.font = `700 ${fontPx}px ${SANS_STACK}`;
    ctx.fillStyle = palette.textPrimary;
    drawWrappedText(ctx, p.headline, hb.x, hb.y, hb.w, Math.round(fontPx * 1.15), 2);
    if (p.subheadline) {
      ctx.font = `400 30px ${SANS_STACK}`;
      ctx.fillStyle = palette.textSecondary;
      drawWrappedText(ctx, p.subheadline, hb.x, hb.y + hb.h - 22, hb.w, 38, 2);
    }
  }

  const urlLayer = findLayer(frame, 'url');
  if (urlLayer) {
    const ub = toRefBox(urlLayer.bounds, w, h);
    fillAndStrokeCard(ctx, ub.x, ub.y, ub.w, ub.h, 16, palette.inverseFill, palette.inverseFill, 1);
    ctx.font = `700 34px ${MONO_STACK}`;
    ctx.fillStyle = palette.textInverse;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(p.url, ub.x + ub.w / 2, ub.y + ub.h / 2, Math.max(40, ub.w - 32));
  }

  const installLayer = findLayer(frame, 'install');
  if (installLayer && p.installCommand) {
    const ib = toRefBox(installLayer.bounds, w, h);
    fillAndStrokeCard(ctx, ib.x, ib.y, ib.w, ib.h, 14, palette.bgElevated, palette.borderHairline, 1.5);
    ctx.font = `500 28px ${MONO_STACK}`;
    ctx.fillStyle = palette.accentLine;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText('$', ib.x + 24, ib.y + ib.h / 2);
    ctx.fillStyle = palette.textPrimary;
    ctx.fillText(p.installCommand, ib.x + 54, ib.y + ib.h / 2, Math.max(40, ib.w - 78));
  }
}
