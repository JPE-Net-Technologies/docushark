/**
 * A shape's look, copied to put on others: **Copy style** and **Paste style**.
 *
 * It's the fill, outline, opacity and text style, and what a kind of shape adds,
 * such as a connector's arrowheads. Not the text, the size or the icon. It's read
 * and applied as a style profile is, so a look crosses between kinds of shape
 * wherever they share a setting. Kept until another is copied or the app closes.
 */

import type { Shape } from '../shapes/Shape';
import { isActiveDocReadOnly } from '../store/documentRegistry';
import { useDocumentStore } from '../store/documentStore';
import { useHistoryStore } from '../store/historyStore';
import { useSessionStore } from '../store/sessionStore';
import { extractStyleFromShape, getProfileUpdates, type StyleProfile } from '../store/styleProfileStore';

let copied: { properties: StyleProfile['properties']; styleProfileId: string | undefined } | null = null;

function selectedShapes(): Shape[] {
  const { shapes } = useDocumentStore.getState();
  return useSessionStore.getState().getSelectedIds().flatMap((id) => shapes[id] ?? []);
}

export const canCopyStyle = () => selectedShapes().length > 0;

/** Copy the look of the selected shape, the first one when there are several. */
export function copyStyle(): void {
  const [shape] = selectedShapes();
  if (!shape) return;
  copied = { properties: extractStyleFromShape(shape, { includeIconStyle: false }), styleProfileId: shape.styleProfileId };
}

export const canPasteStyle = () => copied !== null && canCopyStyle() && !isActiveDocReadOnly();

/** Give every selected shape the copied look, and with it the style profile it goes with, if any. */
export function pasteStyle(): void {
  if (!copied || !canPasteStyle()) return;
  useHistoryStore.getState().push('Paste style');
  for (const shape of selectedShapes()) {
    const look = getProfileUpdates({ properties: copied.properties } as StyleProfile, shape);
    useDocumentStore.getState().updateShape(shape.id, { ...look, styleProfileId: copied.styleProfileId } as Partial<Shape>);
  }
}
