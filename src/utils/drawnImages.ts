/**
 * The icons and file previews a drawing shows. The canvas asks for each as it
 * first draws it, and draws again when it arrives. What is drawn once, for an
 * export or a picture in the writing, has them to wait for: on a canvas page
 * nobody has opened, nothing has asked for them yet.
 *
 * A drawing waits for the images it asked for itself. Anything else on its
 * way, another shape's preview or an icon that never comes, is no concern of
 * its own.
 */

/** An image a drawing asked for that wasn't there to draw. */
export interface MissingImage {
  /** It has come since, and can be drawn. */
  ready: () => boolean;
  /** It's on its way. One that couldn't be loaded isn't. */
  loading: () => boolean;
}

/** How long an export waits for them, before it goes without. */
const IMAGES_LIMIT_MS = 5000;

let missing: MissingImage[] | null = null;

/** Called where a shape is drawn without an image it asked for. */
export function noteMissingImage(image: MissingImage): void {
  missing?.push(image);
}

/** Draw, and return the images it went without. */
export function missingFrom(draw: () => void): MissingImage[] {
  const outer = missing;
  const mine: MissingImage[] = [];
  missing = mine;
  try {
    draw();
  } finally {
    missing = outer;
  }
  return mine;
}

/** Wait while any of them is on its way, for up to `limitMs`. */
export async function imagesArrive(images: readonly MissingImage[], limitMs = IMAGES_LIMIT_MS): Promise<void> {
  const until = Date.now() + limitMs;
  while (images.some((image) => image.loading()) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20));
}
