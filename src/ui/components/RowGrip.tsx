/**
 * RowGrip — the grip a row (or a small floating thing) is dragged by
 * (DSK-294): Layers rows, Pages rows, the class and table member lists in
 * Properties, and the collaborators pill.
 *
 * It draws only the mark; the caller's drag props (ReorderableList's
 * `handleProps`, or its own handlers) are spread onto it. The target and the
 * mark are separate (`rowGrip.css`): a 16px mark, and an invisible square at
 * least 24px for a mouse and 44px for a finger. The square reaches away from
 * the row's content (to the grip's left, and above and below it), so it takes
 * no width from the row and doesn't cover the field beside the grip.
 *
 * On a desktop it shows with its row: put `row-grip-host` on the row. Under a
 * finger it's always there at a quiet level, since a tap leaves a hover behind.
 */

import type { HTMLAttributes } from 'react';
import { GripVertical } from 'lucide-react';

import { Icon } from '../icons';
import './rowGrip.css';

export interface RowGripProps extends HTMLAttributes<HTMLSpanElement> {
  /** The mark's size in px. */
  size?: number;
}

/** The class a row carries so its grip shows when the row is hovered or focused. */
export const ROW_GRIP_HOST = 'row-grip-host';

export function RowGrip({ className, size = 14, ...rest }: RowGripProps) {
  return (
    <span {...rest} className={['row-grip', className ?? ''].filter(Boolean).join(' ')}>
      <Icon icon={GripVertical} size={size} aria-hidden="true" />
    </span>
  );
}
