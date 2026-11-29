/**
 * ShareMenu — the top bar's Share button (DSK-257): share the open document
 * from where the writing is, instead of from Documents.
 *
 * Its items are the catalogue's `shareMenu` commands (`getShareMenuCommands`):
 * sharing with people first, then the files you can send. Like the canvas
 * menu, it keeps what can't run now in the list, greyed, and says why under
 * the people items, so sharing is never just missing.
 *
 * A phone gets {@link PhoneShareMenu}: the same items and reason, as a bottom
 * sheet from an icon in the top bar (DSK-276).
 */

import { useState } from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import {
  DropdownMenu as SheetMenu,
  MENU_SEPARATOR,
  menuAction,
  menuNote,
  type DropdownMenuEntry,
} from '../components/DropdownMenu';
import { Share2 } from 'lucide-react';
import { getShareMenuCommands, recordRecent, type Command } from '../../engine/CommandRegistry';
import { SHARE_BLOCK_REASONS, shareBlock } from '../../services/shareActions';
import { Icon } from '../icons';
import '../components/RichSelect.css';
import './ShareMenu.css';

/** The items that share with people; the rest share a file. */
const PEOPLE = new Set(['share.people', 'share.publish']);

function ShareItem({ command }: { command: Command }) {
  const available = !command.canExecute || command.canExecute();
  return (
    <DropdownMenu.Item
      className="rich-select-item share-menu-item"
      disabled={!available}
      onSelect={() => {
        recordRecent(command.id);
        command.execute();
      }}
    >
      {command.icon && <Icon icon={command.icon} size={14} aria-hidden="true" />}
      <span>{command.label}</span>
    </DropdownMenu.Item>
  );
}

export function ShareMenu() {
  const [open, setOpen] = useState(false);
  // Read while open: availability rests on stores the toolbar doesn't follow.
  const commands = open ? getShareMenuCommands() : [];
  const people = commands.filter((c) => PEOPLE.has(c.id));
  const files = commands.filter((c) => !PEOPLE.has(c.id));
  const block = open ? shareBlock() : null;

  return (
    <DropdownMenu.Root modal={false} open={open} onOpenChange={setOpen}>
      <DropdownMenu.Trigger asChild>
        <button type="button" className="toolbar-menu-chip toolbar-share-btn" title="Share this document">
          <Icon icon={Share2} size={14} aria-hidden="true" />
          <span className="toolbar-label">Share</span>
          <span className="toolbar-tools-chevron" aria-hidden="true">▾</span>
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          className="rich-select-content share-menu-content"
          side="bottom"
          align="end"
          sideOffset={4}
          collisionPadding={8}
        >
          {people.map((command) => (
            <ShareItem key={command.id} command={command} />
          ))}
          {block && (
            <p className="share-menu-reason" role="note">
              {SHARE_BLOCK_REASONS[block]}
            </p>
          )}
          {people.length > 0 && files.length > 0 && <DropdownMenu.Separator className="share-menu-separator" />}
          {files.map((command) => (
            <ShareItem key={command.id} command={command} />
          ))}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/**
 * The phone's Share (DSK-276): an icon in the top bar, opening the same items
 * as {@link ShareMenu} as a bottom sheet, greyed with the same reason where
 * they can't run. Availability is read as it opens, as the desktop menu's is.
 */
export function PhoneShareMenu() {
  const [open, setOpen] = useState(false);
  const commands = open ? getShareMenuCommands() : [];
  const block = open ? shareBlock() : null;
  const toEntry = (command: Command): DropdownMenuEntry =>
    menuAction({
      id: command.id,
      label: command.label,
      icon: command.icon ? <Icon icon={command.icon} size={16} aria-hidden="true" /> : undefined,
      disabled: !(!command.canExecute || command.canExecute()),
      onSelect: () => {
        recordRecent(command.id);
        command.execute();
      },
    });
  const people = commands.filter((c) => PEOPLE.has(c.id)).map(toEntry);
  const files = commands.filter((c) => !PEOPLE.has(c.id)).map(toEntry);
  const entries: DropdownMenuEntry[] = [
    ...people,
    ...(block ? [menuNote(SHARE_BLOCK_REASONS[block])] : []),
    ...(people.length > 0 && files.length > 0 ? [MENU_SEPARATOR] : []),
    ...files,
  ];

  return (
    <SheetMenu
      trigger={
        <>
          <Icon icon={Share2} size={14} aria-hidden="true" />
          <span>Share</span>
        </>
      }
      triggerTitle="Share this document"
      triggerClassName="toolbar-menu-chip toolbar-share-btn"
      sheetTitle="Share"
      entries={entries}
      onOpenChange={setOpen}
    />
  );
}
