/**
 * A labelled select in a form row (DSK-93): the label, then the app's own
 * select filling the rest of the row. It replaced the native `<select>`, which
 * ignored the theme (unreadable menus in dark mode) and drew differently on
 * every platform.
 *
 * The visible label is decoration: the select itself is named with the label
 * and the current choice ("Line Style: Dashed"), as a native select is read out.
 */
import { RichSelect, type RichSelectItem } from './RichSelect';

export interface CompactSelectProps<T extends string> {
  label: string;
  value: T;
  items: RichSelectItem<T>[];
  onChange: (value: T) => void;
  disabled?: boolean;
  /** Row class: `compact-select-row` (the Properties panel's) by default. */
  rowClassName?: string;
  /** Label class: `compact-select-label` by default. */
  labelClassName?: string;
  /** Names the select differently from the visible label (e.g. a symbol). */
  ariaLabel?: string;
}

export function CompactSelect<T extends string>({
  label,
  value,
  items,
  onChange,
  disabled,
  rowClassName = 'compact-select-row',
  labelClassName = 'compact-select-label',
  ariaLabel,
}: CompactSelectProps<T>) {
  return (
    <div className={rowClassName}>
      <span className={labelClassName} aria-hidden="true">
        {label}
      </span>
      <RichSelect
        size="compact"
        label={label}
        value={value}
        items={items}
        onChange={onChange}
        {...(disabled !== undefined ? { disabled } : {})}
        {...(ariaLabel !== undefined ? { ariaLabel } : {})}
      />
    </div>
  );
}
