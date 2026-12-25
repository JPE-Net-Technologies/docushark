/**
 * Image loading and sizing for PDF export: blobs to data URLs, SVG to PNG,
 * formats and scaled dimensions.
 */

import type { JSONContent } from '@tiptap/core';
import { blobStorage } from '../../storage/BlobStorage';
import type { ImageFormat } from 'jspdf';
import type { PDFRenderContext } from './context';

/**
 * Load all embedded images from content as data URLs.
 */
export async function loadEmbeddedImages(content: JSONContent): Promise<Map<string, string>> {
  const images = new Map<string, string>();
  const blobIds = extractBlobIds(content);

  for (const blobId of blobIds) {
    const dataUrl = await loadBlobAsDataUrl(blobId);
    if (dataUrl) {
      images.set(blobId, dataUrl);
    }
  }

  return images;
}

/**
 * Extract all blob IDs from content (recursive).
 */
function extractBlobIds(node: JSONContent): string[] {
  const ids: string[] = [];

  if (node.type === 'image' && node.attrs?.['src']) {
    const src = node.attrs['src'] as string;
    if (src.startsWith('blob://')) {
      ids.push(src.slice(7)); // Remove 'blob://' prefix
    }
  }

  if (node.content) {
    for (const child of node.content) {
      ids.push(...extractBlobIds(child));
    }
  }

  return ids;
}

/**
 * Load a blob as a data URL.
 */
export async function loadBlobAsDataUrl(blobId: string): Promise<string | null> {
  try {
    const blob = await blobStorage.loadBlob(blobId);
    if (!blob) return null;

    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        resolve(reader.result as string);
      };
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  } catch (error) {
    console.error('Failed to load blob:', blobId, error);
    return null;
  }
}

/**
 * Image dimensions result.
 */
interface ImageDimensions {
  width: number;
  height: number;
}

/**
 * Check if a data URL is an SVG image.
 */
export function isSvgDataUrl(dataUrl: string): boolean {
  return dataUrl.startsWith('data:image/svg+xml');
}

/** Millimetres in a CSS pixel: the PDF places pixels at 96 to the inch. */
export const MM_PER_CSS_PX = 25.4 / 96;

/** The scale SVGs have always been drawn and placed at (their pixels at 2x). */
export const SVG_BASE_SCALE = 2;

/**
 * The most pixels one picture may have: under the smallest canvas limit a
 * browser sets (iOS Safari: 16,777,216), past which a canvas draws nothing.
 */
export const MAX_RASTER_PIXELS = 16_000_000;

/** The longest side one picture may have. */
export const MAX_RASTER_SIDE = 8192;

/**
 * The scale to draw a picture at (DSK-42): enough pixels for `dpi` at the
 * width it's placed at, never fewer than `minScale` gives, and within the
 * canvas limits. `cssWidth` and `cssHeight` are its size at scale 1, in CSS
 * pixels; `placedWidthMm` is how wide the PDF shows it.
 */
export function rasterScale(
  cssWidth: number,
  cssHeight: number,
  placedWidthMm: number,
  dpi: number,
  minScale = 1,
): number {
  if (!(cssWidth > 0) || !(cssHeight > 0)) return minScale;
  const forDpi = (dpi * placedWidthMm) / 25.4 / cssWidth;
  const wanted = Math.max(minScale, forDpi);
  const limit = Math.min(
    Math.sqrt(MAX_RASTER_PIXELS / (cssWidth * cssHeight)),
    MAX_RASTER_SIDE / cssWidth,
    MAX_RASTER_SIDE / cssHeight,
  );
  return Math.min(wanted, limit);
}

/** Read a blob (a PNG export) as a data URL. */
export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/**
 * An SVG as a picture for the PDF (DSK-42): drawn with enough pixels for the
 * export's DPI at `placedWidthMm`. `natural` is the SVG's own size. While
 * only measuring nothing is drawn, and the SVG itself comes back: a
 * `MeasureDoc` never reads it.
 */
export async function svgToPdfImage(
  ctx: PDFRenderContext,
  svgDataUrl: string,
  natural: ImageDimensions,
  placedWidthMm: number,
): Promise<string> {
  if (ctx.doc.measuring) return svgDataUrl;
  const scale = rasterScale(natural.width, natural.height, placedWidthMm, ctx.imageDpi, SVG_BASE_SCALE);
  return convertSvgToPng(svgDataUrl, scale);
}

/**
 * Convert an SVG data URL to a PNG data URL using canvas.
 * This is needed because jsPDF doesn't support SVG directly.
 */
export async function convertSvgToPng(svgDataUrl: string, scale: number = SVG_BASE_SCALE): Promise<string> {
  const img = new Image();
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error('Failed to load SVG image'));
    img.src = svgDataUrl;
  });
  return imageToPng(img, scale);
}

/** A loaded image as a PNG data URL, at `scale` times its own size. */
export function imageToPng(img: HTMLImageElement, scale: number): string {
  // Create canvas with scaled dimensions for better quality
  const canvas = document.createElement('canvas');
  // At least a pixel each way: an extreme shape rounds to none, and a canvas
  // without pixels has no PNG, on which the whole export would fail.
  canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Failed to get canvas context');
  ctx.scale(scale, scale);
  ctx.drawImage(img, 0, 0);
  const png = canvas.toDataURL('image/png');
  // Its memory goes now, not when the browser gets to it: an export draws many.
  canvas.width = 0;
  canvas.height = 0;
  return png;
}

/**
 * Extract image format from a data URL.
 * Returns format suitable for jsPDF addImage (JPEG, PNG, GIF, WEBP).
 */
export function getImageFormat(dataUrl: string): ImageFormat {
  const match = dataUrl.match(/^data:image\/([^;]+);/);
  if (match && match[1]) {
    const mimeSubtype = match[1].toLowerCase();

    // Map common formats to jsPDF ImageFormat
    if (mimeSubtype === 'jpeg' || mimeSubtype === 'jpg') return 'JPEG';
    if (mimeSubtype === 'png') return 'PNG';
    if (mimeSubtype === 'gif') return 'GIF89a';
    if (mimeSubtype === 'bmp') return 'BMP';
    if (mimeSubtype === 'webp') return 'WEBP';
  }
  // Default to PNG
  return 'PNG';
}

/**
 * Get image dimensions from a data URL.
 * Returns dimensions in pixels.
 */
export async function getImageDimensions(dataUrl: string): Promise<ImageDimensions> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      resolve({ width: img.naturalWidth, height: img.naturalHeight });
    };
    img.onerror = () => {
      reject(new Error('Failed to load image'));
    };
    img.src = dataUrl;
  });
}

/**
 * Calculate scaled dimensions to fit within max bounds while preserving aspect ratio.
 * @param width - Original width in pixels
 * @param height - Original height in pixels
 * @param maxWidth - Maximum width in mm
 * @param maxHeight - Maximum height in mm
 * @returns Scaled dimensions in mm
 */
export function calculateScaledDimensions(
  width: number,
  height: number,
  maxWidth: number,
  maxHeight: number
): { width: number; height: number } {
  // Convert pixels to mm (assuming 96 DPI for screen images)
  let imgWidthMm = width * MM_PER_CSS_PX;
  let imgHeightMm = height * MM_PER_CSS_PX;

  // Scale down if needed, preserving aspect ratio
  if (imgWidthMm > maxWidth) {
    const scale = maxWidth / imgWidthMm;
    imgWidthMm = maxWidth;
    imgHeightMm *= scale;
  }

  if (imgHeightMm > maxHeight) {
    const scale = maxHeight / imgHeightMm;
    imgHeightMm = maxHeight;
    imgWidthMm *= scale;
  }

  return { width: imgWidthMm, height: imgHeightMm };
}

/**
 * Load an image node's data URL (blob:// or data:), converting SVG → PNG.
 * `width` and `height` are in pixels (an SVG's at its base scale).
 * `placedWidthMm` is how wide the PDF will show it, so an SVG is drawn with
 * enough pixels for the export's DPI there (DSK-42).
 */
export async function loadPdfImage(
  ctx: PDFRenderContext,
  src: string | undefined,
  placedWidthMm?: number,
): Promise<{ dataUrl: string; width: number; height: number } | null> {
  if (!src) return null;
  let dataUrl: string | undefined;
  if (src.startsWith('blob://')) dataUrl = ctx.images.get(src.slice(7));
  else if (src.startsWith('data:')) dataUrl = src;
  if (!dataUrl) return null;
  if (isSvgDataUrl(dataUrl)) {
    const natural = await getImageDimensions(dataUrl);
    const width = natural.width * SVG_BASE_SCALE;
    const height = natural.height * SVG_BASE_SCALE;
    const placed = placedWidthMm ?? width * MM_PER_CSS_PX;
    return { dataUrl: await svgToPdfImage(ctx, dataUrl, natural, placed), width, height };
  }
  const dim = await getImageDimensions(dataUrl);
  return { dataUrl, width: dim.width, height: dim.height };
}
