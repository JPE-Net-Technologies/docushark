/**
 * The icons, file previews and equations a drawing shows. The canvas asks for
 * each as it first draws it, and draws again when it arrives. What is drawn
 * once, for an export or a picture in the writing, has them to wait for: on a
 * canvas page nobody has opened, nothing has asked for them yet.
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
  /** It's a label's equation, drawn as its source instead. */
  equation?: true;
}

/** How long an export waits for them, before it goes without. */
const IMAGES_LIMIT_MS = 5000;

/** Time left to wait for images, for one drawing or shared by several. Drawing takes none of it. */
export interface ImagesWait {
  leftMs: number;
}

let missing: MissingImage[] | null = null;
let waiting = 0;

/** Whether a drawing is waiting for images, or asking for those it will wait for. None may be let go until it has drawn them. */
export function imagesAwaited(): boolean {
  return missing !== null || waiting > 0;
}

/** Whether what is being drawn now will wait for the images it asks for. */
export function drawingWaits(): boolean {
  return missing !== null;
}

/** Called where a shape is drawn without an image it asked for. */
export function noteMissingImage(image: MissingImage): void {
  missing?.push(image);
}

/** Draw, and return the images it went without. */
export function missingFrom(draw: () => void): MissingImage[] {
  const images: MissingImage[] = [];
  missing = images;
  try {
    draw();
  } finally {
    missing = null;
  }
  return images;
}

/** Wait while any of them is on its way, for as long as `wait` has left. */
export async function imagesArrive(images: readonly MissingImage[], wait: ImagesWait = { leftMs: IMAGES_LIMIT_MS }): Promise<void> {
  const from = Date.now();
  waiting++;
  try {
    while (images.some((image) => image.loading()) && Date.now() - from < wait.leftMs) await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    waiting--;
  }
  wait.leftMs -= Date.now() - from;
}

/** Draw, and if anything it shows is on its way, wait for it and draw again. Returns the images it went without. */
export async function drawWithImages(draw: () => void, wait?: ImagesWait): Promise<MissingImage[]> {
  const images = missingFrom(draw);
  if (!images.some((image) => image.loading())) return images;
  await imagesArrive(images, wait);
  return missingFrom(draw);
}
