/**
 * What a DropdownMenu and its sheet on a phone share: a row of colours, and
 * where the arrow keys go.
 */

import { Check, X } from 'lucide-react';

/** One of a row of colours to choose from. */
export interface DropdownMenuColor {
  /** What the colour is called: its tooltip, and its name to a screen reader. */
  label: string;
  /** `null` is the choice of none. */
  color: string | null;
  checked: boolean;
  onSelect: () => void;
}

/** A row of colours, one of them chosen (`menuColors`). */
export function MenuColors({
  label,
  colors,
  onSelect,
}: {
  label: string;
  colors: DropdownMenuColor[];
  onSelect: (chosen: DropdownMenuColor) => void;
}) {
  return (
    <div className="dropdown-menu__colors" role="group" aria-label={label}>
      {colors.map((choice) => (
        <button
          key={choice.label}
          type="button"
          role="menuitemradio"
          aria-checked={choice.checked}
          aria-label={choice.label}
          title={choice.label}
          className={`dropdown-menu__color${choice.color === null ? ' dropdown-menu__color--none' : ''}`}
          style={choice.color === null ? undefined : { backgroundColor: choice.color }}
          onClick={() => onSelect(choice)}
        >
          {choice.color === null ? <X aria-hidden="true" /> : choice.checked && <Check aria-hidden="true" />}
        </button>
      ))}
    </div>
  );
}

/**
 * What Up and Down go through in a menu or its sheet, in order: each item that
 * can be chosen, and of a row of colours only the one to stop at.
 */
export function menuStops(list: HTMLElement | null): HTMLButtonElement[] {
  if (!list) return [];
  const active = document.activeElement;
  // `menuitem` and `menuitemradio`.
  return Array.from(list.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]:not(:disabled)')).filter((item) => {
    if (item.getAttribute('role') === 'menuitem') return true;
    const row = item.closest('[role="group"]');
    const stop = row?.contains(active) ? active : row?.querySelector('[aria-checked="true"]') ?? row?.firstElementChild;
    return item === stop;
  });
}

/** Move the focus up or down a menu, round the ends. */
export function moveMenuFocus(list: HTMLElement | null, delta: 1 | -1): void {
  const items = menuStops(list);
  if (items.length === 0) return;
  const current = items.indexOf(document.activeElement as HTMLButtonElement);
  const next =
    current === -1
      ? delta === 1
        ? 0
        : items.length - 1
      : (current + delta + items.length) % items.length;
  items[next]?.focus({ preventScroll: true });
}

/** Left and Right along the row of colours that has the focus. False when none has. */
export function moveAlongColors(e: React.KeyboardEvent): boolean {
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return false;
  const from = document.activeElement;
  if (from?.getAttribute('role') !== 'menuitemradio') return false;
  const row = Array.from(from.closest('[role="group"]')?.querySelectorAll<HTMLElement>('[role="menuitemradio"]') ?? []);
  const next = row.indexOf(from as HTMLElement) + (e.key === 'ArrowRight' ? 1 : -1);
  e.preventDefault();
  row[(next + row.length) % row.length]?.focus({ preventScroll: true });
  return true;
}
