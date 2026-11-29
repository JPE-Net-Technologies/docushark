/**
 * What "+ Page" offers (DSK-263): a writing page or a diagram, then a page
 * from each connected source ("New page from Notion…"). The strip's "+ Page"
 * and the Pages sidebar's both use it; a phone's Pages sheet asks the same two
 * questions in its own footer.
 *
 * The new page opens in the view it needs ({@link openPage}).
 */

import { currentIntegrationActions } from '../../services/integrationActions';
import { MENU_SEPARATOR, menuAction, type DropdownMenuEntry } from '../components/DropdownMenu';
import { addPage } from './addPage';
import { openPage } from './openPage';
import { PageKindIcon } from './PageKindIcon';
import type { PageKind } from './pageLabel';

/** A connected source's "New page from …" action, by its command id. */
const NEW_PAGE_FROM_SOURCE = /^integration\..+\.newPage$/;

/** The add menu's entries. `onDone` runs after any of them, e.g. to close a sidebar laid over the page. */
export function addPageEntries(onDone?: () => void): DropdownMenuEntry[] {
  const add = (kind: PageKind) => () => {
    openPage(kind, addPage(kind));
    onDone?.();
  };
  const sources = currentIntegrationActions().filter(
    (command) => NEW_PAGE_FROM_SOURCE.test(command.id) && (!command.canExecute || command.canExecute()),
  );
  return [
    menuAction({ id: 'add-prose', label: 'Writing page', icon: <PageKindIcon kind="prose" size={14} />, onSelect: add('prose') }),
    menuAction({ id: 'add-canvas', label: 'Diagram', icon: <PageKindIcon kind="canvas" size={14} />, onSelect: add('canvas') }),
    ...(sources.length > 0
      ? [
          MENU_SEPARATOR,
          ...sources.map((command) =>
            menuAction({
              id: command.id,
              label: command.label,
              icon: command.iconNode ?? undefined,
              onSelect: () => {
                command.execute();
                onDone?.();
              },
            }),
          ),
        ]
      : []),
  ];
}
