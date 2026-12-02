import { useEffect, type Dispatch, type SetStateAction } from 'react';
import { flushSync } from 'react-dom';

/**
 * Toggle a piece of App state when `eventName` fires on window: how the
 * command registry reaches React state it can't see (the palette, the shape
 * search).
 *
 * The registry raises these from its key handler, but React schedules a state
 * change made inside a CustomEvent listener at default priority, in a later
 * task. A key typed straight after Ctrl+K then reached the canvas before the
 * palette and its field existed. `flushSync` renders the change before the key
 * handler returns, so the next key lands in the field.
 */
export function useWindowToggle(eventName: string, setOpen: Dispatch<SetStateAction<boolean>>): void {
  useEffect(() => {
    const toggle = () => flushSync(() => setOpen((open) => !open));
    window.addEventListener(eventName, toggle);
    return () => window.removeEventListener(eventName, toggle);
  }, [eventName, setOpen]);
}
