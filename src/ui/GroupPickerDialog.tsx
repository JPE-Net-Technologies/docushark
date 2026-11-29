/**
 * Choosing a diagram group to show in the writing (DSK-206). "/" and the
 * ribbon's Insert tab open it, so a touch screen can insert a group too: the
 * right-click menu's Insert Group is out of a finger's reach, since a press
 * and hold on text is the system's text selection. Same convention as the
 * citation picker: a portal with `{ editor, onClose }`.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Editor } from '@tiptap/core';
import { Shapes } from 'lucide-react';
import { Icon } from './icons';
import { useDocumentStore } from '../store/documentStore';
import type { GroupShape } from '../shapes/Shape';
import { availableGroups, groupDisplayName, matchGroups } from './embeddedGroups';
import { useBackdropDismiss } from './components/useBackdropDismiss';
import { useDialogKeys } from './components/useDialogKeys';
import { useReturnFocus } from './components/useReturnFocus';
import { useVisualViewportBox } from './mobile/useVisualViewportBox';
import './GroupPickerDialog.css';

export interface GroupPickerDialogProps {
  editor: Editor;
  onClose: () => void;
}

export function GroupPickerDialog({ editor, onClose }: GroupPickerDialogProps) {
  const shapes = useDocumentStore((s) => s.shapes);
  const shapeOrder = useDocumentStore((s) => s.shapeOrder);
  const groups = useMemo(() => availableGroups(shapes, shapeOrder), [shapes, shapeOrder]);
  const [query, setQuery] = useState('');
  const shown = useMemo(() => matchGroups(groups, query), [groups, query]);
  const backdrop = useBackdropDismiss(onClose);
  const viewportBox = useVisualViewportBox();
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  // As the app's other dialogs: Escape reaches it before the writing
  // underneath, Tab stays inside, and a cancel gives focus back to what opened
  // it. An insert leaves focus in the writing.
  useReturnFocus();
  useDialogKeys(dialogRef, onClose);
  useEffect(() => {
    // The search field takes focus as it mounts; without groups there is
    // none, so the close button does.
    if (!dialogRef.current?.contains(document.activeElement)) closeRef.current?.focus();
  }, []);

  const insert = (group: GroupShape) => {
    const attrs: { groupId: string; groupName?: string } = { groupId: group.id };
    const name = group.name || group.label;
    if (name) attrs.groupName = name;
    editor.chain().focus().insertEmbeddedGroup(attrs).run();
    onClose();
  };

  return createPortal(
    // Pinned to the visible part of the screen while a keyboard is up.
    <div className="group-picker-overlay" style={viewportBox} {...backdrop}>
      <div ref={dialogRef} className="group-picker" role="dialog" aria-modal="true" aria-label="Insert a diagram group">
        <header className="group-picker-header">
          <h3>
            <Icon icon={Shapes} size={16} /> Insert a diagram group
          </h3>
          <button ref={closeRef} type="button" className="group-picker-close" onClick={onClose} aria-label="Close">
            ×
          </button>
        </header>
        <div className="group-picker-body">
          {groups.length === 0 ? (
            <p className="group-picker-empty">
              This diagram has no groups yet. Select shapes on the canvas and group them, then insert the group here.
            </p>
          ) : (
            <>
              <input
                type="text"
                className="group-picker-filter"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search groups…"
                aria-label="Search groups"
                autoFocus
              />
              {shown.length === 0 ? (
                <p className="group-picker-noresults">No matching groups.</p>
              ) : (
                <ul className="group-picker-list">
                  {shown.map((group) => (
                    <li key={group.id}>
                      <button type="button" className="group-picker-item" onClick={() => insert(group)}>
                        {group.layerColor && (
                          <span className="group-picker-color" style={{ backgroundColor: group.layerColor }} aria-hidden="true" />
                        )}
                        <span className="group-picker-name">{groupDisplayName(group)}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
