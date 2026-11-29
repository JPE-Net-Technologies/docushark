/**
 * useVisualViewportBox — where a full-screen overlay should sit so the reader
 * can see all of it (DSK-206).
 *
 * An on-screen keyboard shrinks the visual viewport (what is visible) but not
 * the layout viewport that `position: fixed; inset: 0` fills: on iOS, and on
 * Android by default. A dialog centred in such an overlay keeps its place
 * behind the keyboard, with its buttons under it. While part of the layout
 * viewport is hidden, this returns the visual viewport's box as inline styles
 * for the overlay, so the dialog centres in what is left. Otherwise it returns
 * `undefined` and the overlay's own `inset: 0` applies. The dialog must also
 * cap its height at the overlay's (`max-height: … calc(100% - 16px)`).
 *
 * See also `useKeyboardInset`, which reserves the keyboard's height as padding
 * for content anchored to the bottom of the screen.
 */

import { useEffect, useState, type CSSProperties } from 'react';

export function useVisualViewportBox(): CSSProperties | undefined {
  const [box, setBox] = useState<CSSProperties | undefined>(undefined);

  useEffect(() => {
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    if (!vv) return;
    let last = '';
    const update = () => {
      const hiddenBelow = window.innerHeight - vv.height - vv.offsetTop;
      const covered = hiddenBelow >= 1 || vv.offsetTop >= 1;
      const next = covered
        ? {
            top: Math.round(vv.offsetTop),
            left: Math.round(vv.offsetLeft),
            width: Math.round(vv.width),
            height: Math.round(vv.height),
          }
        : null;
      const key = JSON.stringify(next);
      if (key === last) return;
      last = key;
      setBox(next ? { ...next, right: 'auto', bottom: 'auto' } : undefined);
    };
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    update();
    return () => {
      vv.removeEventListener('resize', update);
      vv.removeEventListener('scroll', update);
    };
  }, []);

  return box;
}
