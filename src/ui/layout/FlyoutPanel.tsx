/**
 * FlyoutPanel — collapsible panel wrapper used by Designer + Technician.
 *
 * Renders as a thin rail along the canvas edge; expands into a full panel on:
 *  - rail click
 *  - focus entering the panel body
 *  - shape selection (Properties only — opt-in via `expandOnSelection`, which
 *    with the selection bar on means once More has asked for it; DSK-225)
 *
 * Collapses 500ms after focus leaves the panel, or immediately on Escape /
 * outside-click.
 *
 * A panel with tabs (the side panel Properties and Layers share, DSK-26) can
 * draw its tab row in the header (`headerTitle`), give each tab its own rail
 * button (`railButtons`), and stay open when the selection ends while it's in
 * use (`keepOpenWithoutSelection`). A pin button promotes the panel to docked for the active
 * layout, after which FlyoutPanel renders nothing and the parent is expected
 * to render the wrapped panel itself.
 *
 * A11y: slide animation honors prefers-reduced-motion; expanded body traps
 * focus until Escape / outside-click. ARIA roles on rail and panel.
 */

import { ReactNode, useCallback, useEffect, useId, useRef, useState } from 'react';
import { isEscapeForMenuAbove } from '../components/escapeLayers';
import { X } from 'lucide-react';
import { useSessionStore } from '../../store/sessionStore';
import { useActiveLayoutMode, useActivePanelState, useLayoutActions } from './useLayout';
import { FlyoutUseContext, noteFlyoutUse } from '../hints/flyoutUse';
import { useHintStore } from '../../store/hintStore';
import type { PanelId } from './types';
import './FlyoutPanel.css';

const AUTO_COLLAPSE_DELAY_MS = 500;

export interface FlyoutPanelProps {
  /** Stable panel id (also used for store actions and aria-labelling). */
  panelId: PanelId;
  /** Human-readable label for the rail tooltip + ARIA name. */
  label: string;
  /** Icon rendered on the rail. */
  icon: ReactNode;
  /** When true, the panel auto-expands whenever shape selection becomes non-empty. */
  expandOnSelection?: boolean;
  /** Which side of the canvas this panel docks to. Affects border + chevron. */
  side?: 'left' | 'right';
  /**
   * When false, the rail is hidden entirely — the panel renders nothing in
   * the collapsed state. Used in Relaxed for selection-only Properties.
   */
  showRail?: boolean;
  /**
   * Asked to go away for good, by a closing or Escape or leaving it with something
   * still selected, rather than by the selection ending. With this, the header
   * also offers a close button.
   */
  onDismiss?: (() => void) | undefined;
  /**
   * Drawn in the header in place of the label, as a tab row (DSK-26). The label
   * still names the panel for assistive technology.
   */
  headerTitle?: ReactNode | undefined;
  /**
   * One rail button per entry, in place of the single rail button: each opens
   * the panel and runs its `onActivate` first, as a tab's button picks its tab
   * (DSK-26).
   */
  railButtons?: readonly FlyoutRailButton[] | undefined;
  /**
   * The selection ending doesn't close the panel while the pointer or focus is
   * in it, as when a shape is deleted from the Layers tab (DSK-26). Clicking
   * away, Escape and leaving it still close it.
   */
  keepOpenWithoutSelection?: boolean | undefined;
  /** Runs as the panel opens because of the selection (`expandOnSelection`). */
  onAutoExpand?: (() => void) | undefined;
  /** Opens the panel whenever it changes, after the first render (DSK-26). */
  openSignal?: number | undefined;
  /** Panel body — only mounted/visible when expanded. */
  children: ReactNode;
}

export interface FlyoutRailButton {
  id: string;
  label: string;
  icon: ReactNode;
  /** Runs before the panel opens, as from a click or a hover. */
  onActivate?: () => void;
}

export function FlyoutPanel({
  panelId,
  label,
  icon,
  expandOnSelection = false,
  side = 'right',
  showRail = true,
  onDismiss,
  headerTitle,
  railButtons,
  keepOpenWithoutSelection = false,
  onAutoExpand,
  openSignal,
  children,
}: FlyoutPanelProps) {
  const { togglePin } = useLayoutActions();
  // Body width is sourced from the same store slot PropertyPanel writes to,
  // so resizing in any layout persists and the fly-out body matches the
  // pinned/docked PropertyPanel width at all times.
  const panelState = useActivePanelState(panelId);
  const bodyWidth = panelState.width ?? 280;
  const [isExpanded, setIsExpanded] = useState(false);

  // The first rail on screen: say what rails are (DSK-22).
  useEffect(() => {
    if (showRail) useHintStore.getState().showHint('flyout-panels');
  }, [showRail]);

  // Opened by hand (a rail clicked, not hovered) or resized: twice in a
  // session, the panel's pin suggestion shows (DSK-40).
  const mode = useActiveLayoutMode();
  const noteUse = useCallback(() => noteFlyoutUse(mode, panelId, label), [mode, panelId, label]);
  const expandedRef = useRef(isExpanded);
  expandedRef.current = isExpanded;

  const collapseTimerRef = useRef<number | null>(null);
  // The rail: its one button, or the group of `railButtons`.
  const railRef = useRef<HTMLElement | null>(null);
  // The rail button that last opened the panel: Escape returns focus to it.
  const openerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const labelId = useId();
  // Read by the selection effect without re-running it: switching tabs isn't a
  // selection change, and re-running would close an open panel.
  const keepOpenRef = useRef(keepOpenWithoutSelection);
  keepOpenRef.current = keepOpenWithoutSelection;
  const onAutoExpandRef = useRef(onAutoExpand);
  onAutoExpandRef.current = onAutoExpand;
  // Whether the pointer is over the open body, for `keepOpenWithoutSelection`.
  const pointerInsideRef = useRef(false);

  const cancelCollapseTimer = useCallback(() => {
    if (collapseTimerRef.current !== null) {
      window.clearTimeout(collapseTimerRef.current);
      collapseTimerRef.current = null;
    }
  }, []);

  const scheduleCollapse = useCallback(() => {
    cancelCollapseTimer();
    // A panel-owned popover (color/icon/pattern/border picker) mounts its
    // `[data-flyout-keep-open]` portal asynchronously, so a focusout that races
    // ahead of the mount could schedule a collapse while the popover is open.
    // If one is open when the timer fires, the panel is in use — re-arm instead
    // of collapsing, so we still close once the popover goes away.
    const arm = () => {
      collapseTimerRef.current = window.setTimeout(() => {
        collapseTimerRef.current = null;
        if (document.querySelector('[data-flyout-keep-open]')) {
          arm();
          return;
        }
        setIsExpanded(false);
      }, AUTO_COLLAPSE_DELAY_MS);
    };
    arm();
  }, [cancelCollapseTimer]);

  const expand = useCallback(() => {
    cancelCollapseTimer();
    setIsExpanded(true);
  }, [cancelCollapseTimer]);

  const collapseNow = useCallback(() => {
    cancelCollapseTimer();
    setIsExpanded(false);
  }, [cancelCollapseTimer]);

  // Focus back on the rail button that opened the panel, or the first one.
  const focusRail = useCallback(() => {
    const rail = railRef.current;
    const opener = openerRef.current;
    if (opener && rail?.contains(opener)) opener.focus();
    else if (rail instanceof HTMLButtonElement) rail.focus();
    else rail?.querySelector('button')?.focus();
  }, []);

  // Auto-expand on selection — only Properties opts in. Subscribe to the
  // selectedIds reference (not just .size) so every selection change re-fires
  // the effect, even click-to-click transitions that keep the count at 1
  // (e.g. drilling into a group). This is necessary because a transient
  // empty selection from a rapid click sequence would otherwise leave a
  // pending collapse timer behind that the next click can't cancel.
  const selectedIds = useSessionStore((s) => s.selectedIds);
  const hasSelection = selectedIds.size > 0;
  useEffect(() => {
    if (!expandOnSelection) return;
    if (hasSelection) {
      // Always cancel pending collapse when something is selected — handles
      // the 0 → 1 race where a previous schedule was queued during a brief
      // empty state.
      cancelCollapseTimer();
      if (!expandedRef.current) {
        onAutoExpandRef.current?.();
        expand();
      }
    } else if (expandedRef.current) {
      // In use, a panel that's still useful without a selection stays open: the
      // shape just deleted from the Layers tab was the selection (DSK-26).
      const inUse =
        pointerInsideRef.current ||
        (document.activeElement !== null && (panelRef.current?.contains(document.activeElement) ?? false));
      if (keepOpenRef.current && inUse) return;
      scheduleCollapse();
    }
  }, [selectedIds, hasSelection, expandOnSelection, expand, scheduleCollapse, cancelCollapseTimer]);

  // No longer following the selection, as when the selection bar's More is pressed
  // again: there's nothing left to keep it open.
  const followedSelection = useRef(expandOnSelection);
  useEffect(() => {
    if (followedSelection.current && !expandOnSelection) collapseNow();
    followedSelection.current = expandOnSelection;
  }, [expandOnSelection, collapseNow]);

  // Opened on request ("Show layers", "Browse layers"; DSK-26). The value at
  // mount is old news: a panel remounting after a layout switch stays shut.
  const seenSignal = useRef(openSignal);
  useEffect(() => {
    if (openSignal === undefined || openSignal === seenSignal.current) return;
    seenSignal.current = openSignal;
    expand();
  }, [openSignal, expand]);

  // Collapsing with something still selected is a choice. Collapsing because the
  // selection ended isn't, and the next selection brings it back (DSK-225).
  const wasExpanded = useRef(false);
  useEffect(() => {
    if (wasExpanded.current && !isExpanded && useSessionStore.getState().selectedIds.size > 0) onDismiss?.();
    wasExpanded.current = isExpanded;
  }, [isExpanded, onDismiss]);

  // Focus-trap + outside-click + Escape handling while expanded.
  useEffect(() => {
    if (!isExpanded) return;

    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // A select's list open over the panel takes its own Escape (DSK-93).
        if (isEscapeForMenuAbove(e, panelRef.current)) return;
        // Whatever else Escape does: if it clears the selection too, this still
        // meant the panel.
        onDismiss?.();
        collapseNow();
        focusRail();
      } else if (e.key === 'Tab' && panelRef.current) {
        const focusables = panelRef.current.querySelectorAll<HTMLElement>(
          'a, button, input, textarea, select, [tabindex]:not([tabindex="-1"])'
        );
        if (focusables.length === 0) return;
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      // Inside the panel or its rail — never collapse.
      if (panelRef.current?.contains(target) || railRef.current?.contains(target)) return;
      // A panel-owned popover (e.g. the color palette) renders outside our DOM
      // subtree via a portal but is logically part of the panel. It opts in by
      // tagging its root with `data-flyout-keep-open`, so interacting with it
      // must not collapse us.
      if (target instanceof Element && target.closest('[data-flyout-keep-open]')) return;
      // Selection-driven panels (Properties) let the selection effect own
      // visibility: clicking a different shape keeps a non-empty selection, so
      // collapsing here would race the auto-expand effect (flicker, or a stale
      // expandedRef leaving us stuck closed). Clicking truly away clears the
      // selection, and the selection effect collapses us then.
      if (expandOnSelection && useSessionStore.getState().selectedIds.size > 0) return;
      collapseNow();
    };

    window.addEventListener('keydown', handleKey);
    window.addEventListener('pointerdown', handlePointerDown);
    return () => {
      window.removeEventListener('keydown', handleKey);
      window.removeEventListener('pointerdown', handlePointerDown);
    };
  }, [isExpanded, collapseNow, expandOnSelection, onDismiss, focusRail]);

  // Auto-collapse 500ms after focus leaves the panel body.
  const handleFocusIn = useCallback(() => {
    cancelCollapseTimer();
  }, [cancelCollapseTimer]);

  const handleFocusOut = useCallback(
    (e: React.FocusEvent<HTMLDivElement>) => {
      // A railless overlay (Relaxed's selection-driven Properties) is owned by
      // the selection, not by focus: the parent mounts it while a shape is
      // selected and unmounts on deselect. Focus leaving it — committing an
      // edit, closing a picker — must NOT auto-collapse it, or the next edit
      // finds the panel gone.
      if (!showRail) return;
      // Only schedule collapse if focus left the panel entirely (relatedTarget
      // is null or outside our subtree).
      const next = e.relatedTarget as Node | null;
      if (next && panelRef.current?.contains(next)) return;
      // Focus going nowhere while the pointer is in the panel is a click on
      // something unfocusable inside it, as a Layers row (DSK-26): the panel is
      // in use. Leaving it with the pointer still closes it.
      if (next === null && pointerInsideRef.current) return;
      // Focus moving into a panel-owned portaled popover (color palette, etc.)
      // is still "inside" the panel — don't collapse.
      if (next instanceof Element && next.closest('[data-flyout-keep-open]')) return;
      scheduleCollapse();
    },
    [scheduleCollapse, showRail]
  );

  // Cleanup pending timer on unmount.
  useEffect(() => cancelCollapseTimer, [cancelCollapseTimer]);

  // The body is gone once closed, so no mouseleave will come: the pointer isn't
  // in it, whatever it was over when it closed.
  useEffect(() => {
    if (!isExpanded) pointerInsideRef.current = false;
  }, [isExpanded]);

  const handlePin = useCallback(() => {
    togglePin(panelId);
    // After pinning, the parent will swap us out for a docked render of the
    // same panel; collapsing here keeps the rail from briefly flashing.
    collapseNow();
  }, [togglePin, panelId, collapseNow]);

  const sideClass = side === 'left' ? 'flyout-panel-side-left' : 'flyout-panel-side-right';

  const railHiddenClass = showRail ? '' : 'flyout-panel-no-rail';

  return (
    <div className={`flyout-panel ${sideClass} ${railHiddenClass} ${isExpanded ? 'flyout-panel-expanded' : 'flyout-panel-collapsed'}`}>
      {showRail && !railButtons && (
        <button
          ref={(el) => {
            railRef.current = el;
          }}
          type="button"
          className="flyout-panel-rail"
          aria-label={`Open ${label}`}
          title={label}
          aria-expanded={isExpanded}
          aria-controls={labelId}
          onClick={() => {
            expand();
            noteUse();
          }}
          // Hovering the rail expands too — matches the spec's "hover, focus,
          // or shape-selection" trigger list.
          onMouseEnter={expand}
          tabIndex={isExpanded ? -1 : 0}
        >
          <span className="flyout-panel-rail-icon" aria-hidden="true">{icon}</span>
          <span className="flyout-panel-rail-label" aria-hidden="true">{label}</span>
          <span className="flyout-panel-rail-chevron" aria-hidden="true">›</span>
        </button>
      )}
      {showRail && railButtons && (
        <div
          ref={(el) => {
            railRef.current = el;
          }}
          className="flyout-panel-rail-group"
        >
          {railButtons.map((button) => {
            const open = (e: React.MouseEvent<HTMLButtonElement>) => {
              openerRef.current = e.currentTarget;
              button.onActivate?.();
              expand();
            };
            return (
              <button
                key={button.id}
                type="button"
                className="flyout-panel-rail"
                aria-label={`Open ${button.label}`}
                title={button.label}
                aria-expanded={isExpanded}
                aria-controls={labelId}
                onClick={(e) => {
                  open(e);
                  noteUse();
                }}
                // Hovering opens a closed panel on this button's tab. An open one
                // only stays open: the pointer overshooting the body's scrollbar
                // onto the rail mustn't switch tabs.
                onMouseEnter={(e) => {
                  if (expandedRef.current) cancelCollapseTimer();
                  else open(e);
                }}
                tabIndex={isExpanded ? -1 : 0}
              >
                <span className="flyout-panel-rail-icon" aria-hidden="true">{button.icon}</span>
                <span className="flyout-panel-rail-label" aria-hidden="true">{button.label}</span>
              </button>
            );
          })}
        </div>
      )}

      {isExpanded && (
        <div
          ref={panelRef}
          id={labelId}
          role="region"
          aria-label={label}
          className="flyout-panel-body"
          style={{ width: bodyWidth }}
          onFocus={handleFocusIn}
          onBlur={handleFocusOut}
          onMouseEnter={() => {
            pointerInsideRef.current = true;
            handleFocusIn();
          }}
          onMouseLeave={(e) => {
            pointerInsideRef.current = false;
            // Don't auto-collapse a railless selection overlay (Relaxed) on
            // mouse-leave — the selection owns its visibility. And don't start
            // the timer mid-drag: a resize-handle pull can briefly leave the
            // body's bounds while a button is still held (buttons !== 0).
            if (e.buttons === 0 && showRail) scheduleCollapse();
          }}
        >
          <div className="flyout-panel-header">
            {headerTitle ?? <span className="flyout-panel-header-title">{label}</span>}
            {/* Pin promotes a fly-out to docked. Hidden on the railless Relaxed
                overlay, which has no docked target — pinning there only made
                Properties stick visible (or dismissed it on click). */}
            {showRail && (
              <button
                type="button"
                className="flyout-panel-pin"
                onClick={handlePin}
                aria-label={`Pin ${label} open`}
                title={`Pin ${label} open`}
              >
                <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                  <path d="M9.828.722a.5.5 0 0 1 .354.146l4.95 4.95a.5.5 0 0 1 0 .707c-.48.48-1.072.588-1.503.588-.177 0-.335-.018-.46-.039l-3.134 3.134a5.927 5.927 0 0 1 .16 1.013c.046.702-.032 1.687-.72 2.375a.5.5 0 0 1-.707 0l-2.829-2.828-3.182 3.182c-.195.195-1.219.902-1.414.707-.195-.195.512-1.22.707-1.414l3.182-3.182-2.828-2.829a.5.5 0 0 1 0-.707c.688-.688 1.673-.767 2.375-.72a5.922 5.922 0 0 1 1.013.16l3.134-3.133a2.772 2.772 0 0 1-.04-.461c0-.43.108-1.022.589-1.503a.5.5 0 0 1 .353-.146z" />
                </svg>
              </button>
            )}
            {onDismiss && (
              <button
                type="button"
                className="flyout-panel-pin"
                onClick={collapseNow}
                aria-label={`Close ${label}`}
                title={`Close ${label}`}
              >
                <X size={14} aria-hidden="true" />
              </button>
            )}
          </div>
          <div className="flyout-panel-content">
            <FlyoutUseContext.Provider value={noteUse}>{children}</FlyoutUseContext.Provider>
          </div>
        </div>
      )}
    </div>
  );
}
