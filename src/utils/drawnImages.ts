/**
 * The icons and file previews a drawing shows. The canvas asks for each as it
 * first draws it, and draws again when it arrives. What is drawn once, for an
 * export or a picture in the writing, has them to wait for: on a canvas page
 * nobody has opened, nothing has asked for them yet.
 */
import { isThumbnailLoading } from '../shapes/FileShape';
import type { FileShape, Shape } from '../shapes/Shape';
import { iconsLoading } from './iconCache';

/** How long an export waits for them, before it goes without. */
const IMAGES_LIMIT_MS = 5000;

/** Whether any that these shapes asked for, by being drawn, is still on its way. */
export function imagesLoading(shapes: Record<string, Shape>): boolean {
  return iconsLoading() || Object.values(shapes).some((shape) => shape.type === 'file' && isThumbnailLoading(shape as FileShape));
}

/** Wait for them, for up to `limitMs`. */
export async function imagesLoaded(shapes: Record<string, Shape>, limitMs = IMAGES_LIMIT_MS): Promise<void> {
  const until = Date.now() + limitMs;
  while (imagesLoading(shapes) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20));
}
