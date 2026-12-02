import { useEffect, useState } from 'react';
import { useDocumentStore } from '../store/documentStore';
import { countStaleConnectors } from '../engine/staleConnectors';

/**
 * How long the page must sit still before it is checked again. A drag changes
 * the page every frame; the count only needs to be right once it stops.
 */
export const STALE_CHECK_DELAY_MS = 300;

/**
 * How many connectors on the page face away from the shape they join (DSK-88),
 * checked once the page has been still for `delayMs`. Each check is constant
 * time per connector, so a full pass after a pause costs little even on a big
 * page; nothing runs while shapes are moving.
 */
export function useStaleConnectorCount(delayMs: number = STALE_CHECK_DELAY_MS): number {
  const [count, setCount] = useState(() => countStaleConnectors(useDocumentStore.getState().shapes));

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const check = () => {
      timer = null;
      setCount(countStaleConnectors(useDocumentStore.getState().shapes));
    };
    const unsubscribe = useDocumentStore.subscribe((state, previous) => {
      if (state.shapes === previous.shapes) return;
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(check, delayMs);
    });
    // The page may have changed between the first render and this effect.
    check();
    return () => {
      unsubscribe();
      if (timer !== null) clearTimeout(timer);
    };
  }, [delayMs]);

  return count;
}

/** The rebuild button's name, with how many connectors a rebuild would turn round (DSK-88). */
export function rebuildLabel(stale: number): string {
  if (stale === 0) return 'Rebuild all connector routes';
  return `Rebuild all connector routes (${stale} ${stale === 1 ? 'connector faces' : 'connectors face'} the wrong way)`;
}
