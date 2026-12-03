/**
 * The keyboard shortcuts overlay (DSK-22). `?` opens it when you aren't
 * typing, as does "Keyboard shortcuts" in the command palette: every shortcut
 * for what's on screen, by group. `?` again, Esc or a click closes it, and
 * focus goes back where it was.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { getAllCommands } from '../../engine/CommandRegistry';
import { useScreenInputs, viewsShown } from '../pages/pagesOnScreen';
import { useReturnFocus } from '../layout/useReturnFocus';
import { shortcutGroups } from './shortcutGroups';
import './ShortcutsOverlay.css';

/** The event the "Keyboard shortcuts" command sends: open the overlay, or close it. */
export const TOGGLE_SHORTCUTS_EVENT = 'docushark:toggle-shortcuts';

export function ShortcutsOverlay() {
  const [open, setOpen] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const shown = viewsShown(useScreenInputs());
  useReturnFocus(open);

  useEffect(() => {
    const toggle = () => setOpen((was) => !was);
    window.addEventListener(TOGGLE_SHORTCUTS_EVENT, toggle);
    return () => window.removeEventListener(TOGGLE_SHORTCUTS_EVENT, toggle);
  }, []);

  // Esc closes it, and goes no further: it mustn't also clear the selection.
  useEffect(() => {
    if (!open) return undefined;
    panel.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open]);

  const groups = useMemo(
    () => (open ? shortcutGroups(getAllCommands(), shown) : []),
    // The surfaces' flags, not the object, which is new every render.
    [open, shown.canvas, shown.prose],
  );

  if (!open) return null;
  return (
    <div className="shortcuts-overlay" role="presentation" onClick={() => setOpen(false)}>
      <div ref={panel} className="shortcuts-panel" role="dialog" aria-modal="true" aria-label="Keyboard shortcuts" tabIndex={-1}>
        <header className="shortcuts-header">
          <h2 className="shortcuts-title">Keyboard shortcuts</h2>
          <span className="shortcuts-hint">
            <kbd>?</kbd> or <kbd>Esc</kbd> to close
          </span>
        </header>
        <div className="shortcuts-groups">
          {groups.map((group) => (
            <section key={group.category} className="shortcuts-group" aria-label={group.category}>
              <h3 className="shortcuts-group-title">{group.category}</h3>
              <dl className="shortcuts-list">
                {group.rows.map((row) => (
                  <div key={row.id} className="shortcuts-row">
                    <dt className="shortcuts-label">{row.label}</dt>
                    <dd className="shortcuts-keys">
                      <kbd>{row.shortcut}</kbd>
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
