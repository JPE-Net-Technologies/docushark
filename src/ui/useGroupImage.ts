/**
 * A group on the canvas as a picture in the writing: found on whichever page
 * it's drawn, and drawn again when it changes. Nothing here is written into the
 * document: a picture is only this window's, and writing it down made opening a
 * document an edit to it.
 */
import { useEffect, useMemo, useState } from 'react';
import { useCollaborationStore } from '../collaboration/collaborationStore';
import { usePaperModeActive } from '../paper/usePaperMode';
import { GROUP_PICTURE_PADDING } from '../shapes/groupPicture';
import { findGroup, samePicture, watchDiagrams, type GroupSource } from '../store/diagramSources';
import { useThemeStore } from '../store/themeStore';
import { imagesLoading } from '../utils/drawnImages';
import { exportPixelSize, exportToPng, getExportBounds } from '../utils/exportUtils';

/** Drawn at twice its size, so it stays sharp on a dense screen... */
const PICTURE_SCALE = 2;
/** ...unless that takes more than these: a phone refuses a canvas over about 16 million pixels. */
const PICTURE_MAX_PIXELS = 8_000_000;
const PICTURE_MAX_SIDE = 8192;
/** How long a group must be missing before it counts as gone: a document still loading hasn't lost it. */
export const GONE_AFTER_MS = 1500;

/**
 * The group `groupId` as it is now, on any canvas page, or whether it's gone.
 * Key the component by the group: its picture stays up until the next is ready.
 */
export function useGroupSource(groupId: string | null): { source: GroupSource | null; gone: boolean } {
  const [source, setSource] = useState(() => findGroup(groupId));
  useEffect(() => {
    const look = () =>
      setSource((before) => {
        const now = findGroup(groupId);
        return samePicture(before, now) ? before : now;
      });
    look();
    return watchDiagrams(look);
  }, [groupId]);

  // A shared document's shapes arrive with its first sync.
  const arriving = useCollaborationStore((state) => state.isActive && !state.isAdopted);
  const [gone, setGone] = useState(false);
  useEffect(() => {
    setGone(false);
    if (source || arriving) return;
    const timer = setTimeout(() => setGone(true), GONE_AFTER_MS);
    return () => clearTimeout(timer);
  }, [source, arriving]);
  return { source, gone };
}

/** How long a picture waits for its icons and file previews. One that comes later has it drawn again. */
const IMAGES_WAIT_MS = 500;
/** How long a drawing keeps the next waiting, if it never ends. */
const TURN_MS = 5000;

/** One at a time: a document that opens on many diagrams draws them in turn. */
let lastDrawing: Promise<unknown> = Promise.resolve();

/** Draw when its turn comes; null if nobody wants it by then. */
function drawInTurn(source: GroupSource, scale: number, onDark: boolean, wanted: () => boolean): Promise<Blob | null> {
  const draw = () =>
    wanted()
      ? exportToPng(source, {
          format: 'png',
          scope: 'selection',
          scale,
          // The writing shows through, whatever its colour or gradient.
          background: null,
          autoInk: onDark ? 'white' : 'black',
          padding: GROUP_PICTURE_PADDING,
          filename: 'group',
          imagesLimitMs: IMAGES_WAIT_MS,
        })
      : null;
  const drawing = lastDrawing.then(draw);
  const turnOver = new Promise((resolve) => setTimeout(resolve, TURN_MS));
  lastDrawing = Promise.race([drawing, turnOver]).catch(() => {});
  return drawing;
}

export interface GroupImage {
  /** The picture so far: the one before, until the next is ready. */
  url: string | null;
  /** The size it's shown at, known before it's drawn, so the text below doesn't jump. */
  width: number;
  height: number;
  failed: boolean;
}

export function useGroupImage(source: GroupSource | null): GroupImage {
  // Paper Mode is the printed page: light, whatever the theme.
  const paper = usePaperModeActive();
  const onDark = useThemeStore((state) => state.resolvedTheme === 'dark') && !paper;
  const { width, height } = useMemo(() => {
    const bounds = source && getExportBounds(source, 'selection');
    return bounds ? exportPixelSize(bounds, GROUP_PICTURE_PADDING, 1) : { width: 0, height: 0 };
  }, [source]);
  const [drawn, setDrawn] = useState<{ url: string | null; failed: boolean }>({ url: null, failed: false });
  const [imagesArrived, setImagesArrived] = useState(0);

  useEffect(() => {
    if (!source) return;
    let wanted = true;
    let late: ReturnType<typeof setInterval> | undefined;
    const scale = Math.min(
      PICTURE_SCALE,
      Math.sqrt(PICTURE_MAX_PIXELS / (width * height)),
      PICTURE_MAX_SIDE / Math.max(width, height),
    );
    drawInTurn(source, scale, onDark, () => wanted).then(
      (blob) => {
        if (!wanted || !blob) return;
        setDrawn({ url: URL.createObjectURL(blob), failed: false });
        if (!imagesLoading(source.shapes)) return;
        late = setInterval(() => {
          if (imagesLoading(source.shapes)) return;
          clearInterval(late);
          setImagesArrived((times) => times + 1);
        }, IMAGES_WAIT_MS);
      },
      (error) => {
        console.error('[diagram] Failed to draw a group in the writing:', error);
        if (wanted) setDrawn((before) => ({ ...before, failed: true }));
      },
    );
    return () => {
      wanted = false;
      clearInterval(late);
    };
  }, [source, width, height, onDark, imagesArrived]);

  // Each picture is let go when the next replaces it, or when the diagram closes.
  const { url } = drawn;
  useEffect(() => () => void (url && URL.revokeObjectURL(url)), [url]);

  return { ...drawn, width, height };
}
