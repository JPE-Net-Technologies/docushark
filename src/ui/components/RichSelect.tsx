import { Fragment, useCallback, useRef, useState, type ReactNode } from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import './RichSelect.css';

/**
 * One entry in a {@link RichSelect}. `render` lets an entry draw itself richly
 * (e.g. a heading option styled as an actual H1); `label` is the plain-text
 * fallback shown in the trigger and used for keyboard type-ahead.
 */
export interface RichSelectItem<T extends string> {
  value: T;
  label: string;
  /** Rich content for the option row. Falls back to `label` when omitted. */
  render?: (active: boolean) => ReactNode;
  /** Type-ahead text (defaults to `label`). */
  keywords?: string;
  /**
   * A heading over a run of options, as `<optgroup>` gives a native select.
   * Consecutive items with the same group share one heading.
   */
  group?: string;
  /** Listed, but can't be chosen. */
  disabled?: boolean;
}

export interface RichSelectProps<T extends string> {
  value: T;
  onChange: (value: T) => void;
  items: RichSelectItem<T>[];
  /** Custom trigger content; defaults to the current item's label + a chevron. */
  trigger?: ReactNode;
  /** Opportunistically open on hover (default off). Click/keyboard always work. */
  hoverOpen?: boolean;
  align?: 'start' | 'center' | 'end';
  ariaLabel?: string;
  /**
   * What the control sets, e.g. "Line style". The trigger is then named with the
   * current choice, "Line style: Dashed", the way a native select is read out.
   * `ariaLabel` overrides it.
   */
  label?: string;
  /** Trigger text when no item has the value: a picker that acts on a choice. */
  placeholder?: string;
  /** Extra class on the trigger button. */
  className?: string;
  minWidth?: number;
  /** `compact` fills a form row at the panel's control height (DSK-93). */
  size?: 'default' | 'compact';
  disabled?: boolean;
  /** The trigger's id, so a `<label htmlFor>` can point at it. */
  id?: string;
  title?: string;
}

const HOVER_CLOSE_DELAY_MS = 200;

/**
 * A reusable, accessible rich select built on Radix DropdownMenu (keyboard nav,
 * type-ahead, focus management, and collision-aware positioning come for free).
 * Single-select via a RadioGroup; entries can render rich content. Supports an
 * opportunistic hover-to-open mode. Keep this out of always-loaded chrome so the
 * Radix dependency stays in lazy chunks (JP-149).
 */
export function RichSelect<T extends string>({
  value,
  onChange,
  items,
  trigger,
  hoverOpen = false,
  align = 'start',
  ariaLabel,
  label,
  placeholder,
  className,
  minWidth,
  size = 'default',
  disabled,
  id,
  title,
}: RichSelectProps<T>) {
  const [open, setOpenState] = useState(false);
  const openRef = useRef(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  // How the list opened (DSK-93). Hovering past the control mustn't take focus
  // from where the person is typing, and closing gives it back.
  const hoverOpenedRef = useRef(false);
  const focusBeforeRef = useRef<HTMLElement | null>(null);
  // The pointer that pressed the trigger, until its click.
  const pressRef = useRef<'mouse' | 'other' | null>(null);

  const setOpen = useCallback((next: boolean, byHover = false) => {
    if (next && !openRef.current) {
      hoverOpenedRef.current = byHover;
      const active = document.activeElement;
      focusBeforeRef.current = active instanceof HTMLElement && active !== document.body ? active : null;
    }
    openRef.current = next;
    setOpenState(next);
  }, []);

  const clearCloseTimer = () => {
    if (closeTimer.current) {
      clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  };
  const openNow = useCallback(() => {
    clearCloseTimer();
    setOpen(true, true);
  }, [setOpen]);
  const scheduleClose = useCallback(() => {
    clearCloseTimer();
    closeTimer.current = setTimeout(() => setOpen(false), HOVER_CLOSE_DELAY_MS);
  }, [setOpen]);

  // A list opened by hovering leaves focus where it was (DSK-93). Radix keeps
  // onOpenAutoFocus off the menu's public props, but its content takes it and
  // runs it before moving focus in (MenuContentImpl); RichSelect.test guards it.
  const keepFocusOnHoverOpen: object = {
    onOpenAutoFocus: (event: Event) => {
      if (hoverOpenedRef.current) event.preventDefault();
    },
  };

  const current = items.find((item) => item.value === value);
  const shown = current?.label ?? placeholder ?? '';
  const hoverProps = hoverOpen && !disabled ? { onMouseEnter: openNow, onMouseLeave: scheduleClose } : {};
  const classes = ['rich-select-trigger'];
  if (size === 'compact') classes.push('rich-select-trigger--compact');
  if (className) classes.push(className);

  return (
    <DropdownMenu.Root open={open && !disabled} onOpenChange={(next) => setOpen(next)} modal={false}>
      <DropdownMenu.Trigger
        asChild
        disabled={disabled}
        onPointerDown={(event) => {
          pressRef.current = event.pointerType === 'mouse' ? 'mouse' : 'other';
          // A finger or a pen opens the list on the tap, as a native select's
          // does, so a scroll that starts on the control leaves it shut. Radix
          // opens on pointerdown whatever the pointer; this skips that (DSK-93).
          if (event.pointerType !== 'mouse') event.preventDefault();
        }}
        onClick={() => {
          const byMouse = pressRef.current === 'mouse';
          pressRef.current = null;
          // A mouse opened it on the press. A tap opens it here, and so does a
          // click with no press at all (assistive technology).
          if (!byMouse && !disabled && !openRef.current) setOpen(true);
        }}
      >
        <button
          type="button"
          // Only an id of our own: an undefined one would replace the id Radix
          // gives the trigger, and the list is labelled by that id.
          {...(id !== undefined ? { id } : {})}
          title={title}
          disabled={disabled}
          className={classes.join(' ')}
          aria-label={ariaLabel ?? (label ? `${label}: ${shown}` : undefined)}
          style={minWidth !== undefined ? { minWidth } : undefined}
          {...hoverProps}
        >
          {trigger ?? (
            <>
              <span className="rich-select-trigger-label">{shown}</span>
              <svg
                className="rich-select-chevron"
                width="12"
                height="12"
                viewBox="0 0 12 12"
                aria-hidden="true"
              >
                <path fill="currentColor" d="M2 4l4 4 4-4" />
              </svg>
            </>
          )}
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          className="rich-select-content"
          // Part of whatever panel opened it, though it portals to the body: a
          // fly-out mustn't collapse while it's in use (FlyoutPanel).
          data-flyout-keep-open=""
          side="bottom"
          align={align}
          sideOffset={4}
          collisionPadding={8}
          ref={contentRef}
          {...(id !== undefined ? { 'aria-labelledby': id } : {})}
          {...keepFocusOnHoverOpen}
          onCloseAutoFocus={(e) => {
            // Focus goes back to the trigger, as a native select's does, unless
            // the choice moved it on purpose: the ribbon's selects put it back
            // in the editor (DSK-93).
            const active = document.activeElement;
            if (active && active !== document.body && !contentRef.current?.contains(active)) {
              e.preventDefault();
              return;
            }
            // A list opened by hovering gives focus back to where it was, so
            // brushing past the control doesn't leave it on the trigger, where
            // the next key would open the list.
            if (hoverOpenedRef.current) {
              e.preventDefault();
              if (focusBeforeRef.current?.isConnected) focusBeforeRef.current.focus({ preventScroll: true });
            }
          }}
          {...hoverProps}
        >
          <RichSelectItems value={value} onChange={onChange} items={items} />
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/**
 * A RichSelect's options as a radio group, for a menu that holds more than one
 * list under its own headings (the ribbon's Document menu). Render it inside a
 * Radix `DropdownMenu.Content`.
 */
export function RichSelectItems<T extends string>({
  value,
  onChange,
  items,
}: Pick<RichSelectProps<T>, 'value' | 'onChange' | 'items'>) {
  return (
    <DropdownMenu.RadioGroup
      value={value}
      // Choosing the current option changes nothing, as with a native select,
      // whose change event doesn't fire for it (DSK-93).
      onValueChange={(v) => {
        if (v !== value) onChange(v as T);
      }}
    >
      {items.map((item, index) => {
        const heading = item.group !== undefined && item.group !== items[index - 1]?.group;
        return (
          <Fragment key={item.value}>
            {heading && index > 0 && <DropdownMenu.Separator className="rich-select-separator" />}
            {heading && <DropdownMenu.Label className="rich-select-group">{item.group}</DropdownMenu.Label>}
            <DropdownMenu.RadioItem
              value={item.value}
              textValue={item.keywords ?? item.label}
              className="rich-select-item"
              {...(item.disabled ? { disabled: true } : {})}
            >
              <span className="rich-select-item-check">
                <DropdownMenu.ItemIndicator>
                  <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                    <path d="M10 3L4.5 8.5 2 6" stroke="currentColor" strokeWidth="1.5" fill="none" />
                  </svg>
                </DropdownMenu.ItemIndicator>
              </span>
              <span className="rich-select-item-body">
                {item.render ? item.render(item.value === value) : item.label}
              </span>
            </DropdownMenu.RadioItem>
          </Fragment>
        );
      })}
    </DropdownMenu.RadioGroup>
  );
}

export default RichSelect;
