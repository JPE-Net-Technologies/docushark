/**
 * A page's menu (DSK-260).
 *
 * One description of a page's actions, whichever way it's opened: a
 * right-click, the ⋯ on its tab, press and hold, or Shift+F10 on a focused
 * tab. The page strips and the Navigator build it here, so they can't drift
 * apart. On a phone it opens as a sheet headed by the page's name and facts.
 */

import { DropdownMenu, MENU_SEPARATOR, menuAction, menuHeading, type DropdownMenuEntry } from '../components/DropdownMenu';
import { providerLabel, useIntegrationHubStore } from '../../store/integrationHubStore';
import {
  detachMirrorPageWithConfirm,
  openMirrorSource,
  refreshMirrorPageWithFeedback,
} from '../../services/mirrorPageActions';
import type { PageMirrorMeta } from '../../types/PageMirror';

/** The colors a writing page's tab can take. */
export const PAGE_COLORS: readonly { name: string; value: string }[] = [
  { name: 'Red', value: '#ef4444' },
  { name: 'Orange', value: '#f97316' },
  { name: 'Yellow', value: '#eab308' },
  { name: 'Green', value: '#22c55e' },
  { name: 'Cyan', value: '#06b6d4' },
  { name: 'Blue', value: '#3b82f6' },
  { name: 'Violet', value: '#8b5cf6' },
  { name: 'Pink', value: '#ec4899' },
  { name: 'Gray', value: '#6b7280' },
];

/** A mirrored page's source actions, the same wherever the page is listed. */
export function mirrorPageMenuEntries(
  pageId: string,
  mirror: PageMirrorMeta,
  onAddSubpages: () => void,
): DropdownMenuEntry[] {
  const source = providerLabel(useIntegrationHubStore.getState().hub, mirror.provider);
  const url = mirror.url;
  return [
    menuAction({ id: 'refresh', label: 'Refresh from source', onSelect: () => void refreshMirrorPageWithFeedback(pageId) }),
    menuAction({ id: 'ingest', label: 'Add subpages…', onSelect: onAddSubpages }),
    ...(url ? [menuAction({ id: 'open-external', label: `Open in ${source}`, onSelect: () => openMirrorSource(url) })] : []),
    menuAction({ id: 'detach', label: `Detach from ${source}`, onSelect: () => void detachMirrorPageWithConfirm(pageId, source) }),
  ];
}

/** Where Move to… can put a page: after one of these, or at the start (DSK-261). */
export interface PageMoveOptions {
  /** The other pages (or page groups) it can follow, in order, by the names they show. */
  targets: readonly { id: string; label: string }[];
  /** The page it follows now, or null when it's first: that choice changes nothing. */
  currentAfter: string | null;
  /** Move it after `afterId`, or to the start for null. */
  onMove: (afterId: string | null) => void;
}

/** A writing page's group actions (DSK-262). */
export interface PageGroupOptions {
  /** The pages it could become a subpage of, by the names they show. */
  candidates: readonly { id: string; label: string }[];
  onJoin: (parentId: string) => void;
  /** Present when it's a subpage that can leave its group. */
  leave?: { parentLabel: string; onLeave: () => void } | undefined;
}

export interface PageMenuOptions {
  /** The page's facts as one line, heading the menu where there's no hover card (touch). */
  heading?: string | undefined;
  /** "Open", first: for lists where choosing the row isn't the only way to open it. */
  onOpen?: (() => void) | undefined;
  /** Absent where the page can't be renamed: a mirror (it follows its source) or a view-only document. */
  onRename?: (() => void) | undefined;
  /** Rename opens a dialog rather than editing in place, so its label ends in "…". */
  renameInDialog?: boolean | undefined;
  /** Writing pages only: diagram pages have no color. */
  color?: { current: string | undefined; onPick: (color: string | undefined) => void } | undefined;
  /** Writing pages that can take subpages (DSK-262). */
  onAddSubpage?: (() => void) | undefined;
  onDuplicate?: (() => void) | undefined;
  /** Subpage of… and Move out of: a writing page's group, without dragging (DSK-262). */
  group?: PageGroupOptions | undefined;
  /** Move to…, the way to reorder without dragging. */
  move?: PageMoveOptions | undefined;
  /** More of the list's own actions, after Duplicate and Move to…. */
  extra?: DropdownMenuEntry[] | undefined;
  /** A mirror page's source actions ({@link mirrorPageMenuEntries}). */
  mirror?: DropdownMenuEntry[] | undefined;
  /** Absent in a view-only document. */
  onDelete?: (() => void) | undefined;
  /** False for the last page of its kind on show: Delete is shown but unavailable. */
  canDelete: boolean;
  /** How many subpages Delete takes with it (DSK-262). */
  subpageCount?: number | undefined;
}

function moveSubmenu({ targets, currentAfter, onMove }: PageMoveOptions): DropdownMenuEntry {
  return {
    kind: 'submenu',
    id: 'move',
    label: 'Move to…',
    entries: [
      menuAction({ id: 'move-start', label: 'The start', disabled: currentAfter === null, onSelect: () => onMove(null) }),
      ...targets.map((t) =>
        menuAction({
          id: `move-after-${t.id}`,
          label: `After “${t.label}”`,
          disabled: currentAfter === t.id,
          onSelect: () => onMove(t.id),
        }),
      ),
    ],
  };
}

/** "Delete page", or "Delete page and its 2 subpages": it says what goes (DSK-262). */
export function deleteLabel(subpages: number): string {
  if (subpages <= 0) return 'Delete page';
  return `Delete page and its ${subpages} subpage${subpages === 1 ? '' : 's'}`;
}

function groupEntries({ candidates, onJoin, leave }: PageGroupOptions): DropdownMenuEntry[] {
  const entries: DropdownMenuEntry[] = [];
  if (candidates.length > 0) {
    entries.push({
      kind: 'submenu',
      id: 'subpage-of',
      label: 'Subpage of…',
      entries: candidates.map((c) =>
        menuAction({ id: `subpage-of-${c.id}`, label: `“${c.label}”`, onSelect: () => onJoin(c.id) }),
      ),
    });
  }
  if (leave) {
    entries.push(menuAction({ id: 'move-out', label: `Move out of “${leave.parentLabel}”`, onSelect: leave.onLeave }));
  }
  return entries;
}

export function pageMenuEntries(options: PageMenuOptions): DropdownMenuEntry[] {
  const entries: DropdownMenuEntry[] = [];
  if (options.heading) entries.push(menuHeading(options.heading));
  if (options.onOpen) entries.push(menuAction({ id: 'open', label: 'Open', onSelect: options.onOpen }));
  if (options.onRename) {
    const label = options.renameInDialog ? 'Rename…' : 'Rename';
    entries.push(menuAction({ id: 'rename', label, onSelect: options.onRename }));
  }
  if (options.color) {
    const { current, onPick } = options.color;
    entries.push({
      kind: 'submenu',
      id: 'color',
      label: 'Color',
      detail: PAGE_COLORS.find((c) => c.value === current)?.name,
      entries: [
        ...PAGE_COLORS.map((c) =>
          menuAction({
            id: `color-${c.name.toLowerCase()}`,
            label: c.name,
            swatchColor: c.value,
            checked: c.value === current,
            onSelect: () => onPick(c.value),
          }),
        ),
        MENU_SEPARATOR,
        menuAction({ id: 'color-none', label: 'No color', swatchColor: null, checked: current === undefined, onSelect: () => onPick(undefined) }),
      ],
    });
  }
  if (options.onAddSubpage) entries.push(menuAction({ id: 'add-subpage', label: 'Add a subpage', onSelect: options.onAddSubpage }));
  if (options.onDuplicate) entries.push(menuAction({ id: 'duplicate', label: 'Duplicate', onSelect: options.onDuplicate }));
  if (options.move && options.move.targets.length > 0) entries.push(moveSubmenu(options.move));
  if (options.group) entries.push(...groupEntries(options.group));
  if (options.extra) entries.push(...options.extra);
  if (options.mirror && options.mirror.length > 0) entries.push(MENU_SEPARATOR, ...options.mirror);
  if (options.onDelete) {
    entries.push(
      MENU_SEPARATOR,
      menuAction({
        id: 'delete',
        label: deleteLabel(options.subpageCount ?? 0),
        danger: true,
        disabled: !options.canDelete,
        onSelect: options.onDelete,
      }),
    );
  }
  return entries;
}

/** Where a page's menu opens: the page, and a viewport point. */
export interface PageMenuAnchor {
  pageId: string;
  x: number;
  y: number;
}

interface PageMenuProps {
  anchor: PageMenuAnchor | null;
  entries: DropdownMenuEntry[];
  /** The page's name: what a phone's sheet is titled. */
  title: string;
  /** The page's facts, under the sheet's title. */
  subtitle?: string | undefined;
  onClose: () => void;
}

/** A page's menu at a point, or as a sheet on a phone. */
export function PageMenu({ anchor, entries, title, subtitle, onClose }: PageMenuProps) {
  return (
    <DropdownMenu
      open={anchor !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      anchorPoint={anchor}
      entries={entries}
      sheetTitle={title}
      sheetSubtitle={subtitle}
    />
  );
}
