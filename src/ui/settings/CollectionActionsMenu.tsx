/**
 * CollectionActionsMenu — what can be done to one collection: rename, colour,
 * delete. Shared by the sidebar in `DocumentsHome` and the grouped list's
 * sections in `DocumentList`, so both offer the same (JP-380). The host shows it
 * only where the workspace would accept the change.
 */

import { MoreHorizontal, Pencil, Trash2 } from 'lucide-react';
import { COLLECTION_SWATCHES, COLLECTION_SWATCH_NAMES, type Collection } from '../../store/collectionStore';
import { DropdownMenu, MENU_SEPARATOR, menuAction, menuColors, menuHeading } from '../components/DropdownMenu';

interface CollectionActionsMenuProps {
  collection: Collection;
  onRename: (collection: Collection) => void;
  onDelete: (collection: Collection) => void;
  onRecolor: (collection: Collection, color: string | undefined) => void;
}

export function CollectionActionsMenu({ collection, onRename, onDelete, onRecolor }: CollectionActionsMenuProps) {
  // Each colour is named and the current one is checked: they were unnamed
  // dots, read out by their hex codes (DSK-206).
  const choice = (label: string, color: string | undefined) => ({
    label,
    color: color ?? null,
    checked: collection.color === color,
    onSelect: () => onRecolor(collection, color),
  });
  return (
    <DropdownMenu
      trigger={<MoreHorizontal size={16} aria-hidden="true" />}
      triggerClassName="document-browser__section-menu-btn"
      triggerTitle="Collection actions"
      sheetTitle={collection.name}
      sheetSubtitle="Collection"
      refocusOnSelect
      entries={[
        menuAction({
          id: 'rename',
          label: 'Rename…',
          icon: <Pencil size={16} aria-hidden="true" />,
          onSelect: () => onRename(collection),
        }),
        menuHeading('Colour'),
        menuColors('Colour', [
          ...COLLECTION_SWATCHES.map((color) => choice(COLLECTION_SWATCH_NAMES[color] ?? color, color)),
          choice('No colour', undefined),
        ]),
        MENU_SEPARATOR,
        menuAction({
          id: 'delete',
          label: 'Delete collection…',
          icon: <Trash2 size={16} aria-hidden="true" />,
          danger: true,
          onSelect: () => onDelete(collection),
        }),
      ]}
    />
  );
}
