/**
 * Choosing a diagram to show in the writing (DSK-206): a group on any canvas
 * page, with a picture of the one it's on, since most groups have no name.
 * "/" and the ribbon's Insert tab open it, so a touch screen can insert one
 * too: the right-click menu's Insert Diagram is out of a finger's reach, since
 * a press and hold on text is the system's text selection. Same convention as
 * the citation picker: a portal with `{ editor, onClose }`.
 */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import type { Editor } from '@tiptap/core';
import { Shapes } from 'lucide-react';
import { Icon } from './icons';
import type { GroupChoice } from '../store/diagramSources';
import { usePageStore } from '../store/pageStore';
import { embedAttributes, groupDisplayName, matchGroups, useGroupChoices } from './embeddedGroups';
import { useBackdropDismiss } from './components/useBackdropDismiss';
import { useDialogKeys } from './components/useDialogKeys';
import { useReturnFocus } from './components/useReturnFocus';
import { useVisualViewportBox } from './mobile/useVisualViewportBox';
import { readPageLabel } from './pages/readPageLabel';
import { useGroupImage, useGroupSource } from './useGroupImage';
import './GroupPickerDialog.css';

export interface GroupPickerDialogProps {
  editor: Editor;
  onClose: () => void;
}

export function GroupPickerDialog({ editor, onClose }: GroupPickerDialogProps) {
  const choices = useGroupChoices();
  const manyPages = usePageStore((s) => s.pageOrder.length > 1);
  const [query, setQuery] = useState('');
  const shown = useMemo(() => matchGroups(choices, query), [choices, query]);
  const [at, setAt] = useState(0);
  const active = shown[Math.min(at, shown.length - 1)];
  const listId = useId();
  const optionId = (choice: GroupChoice) => `${listId}-${choice.group.id}`;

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

  const insert = ({ group }: GroupChoice) => {
    editor.chain().focus().insertEmbeddedGroup(embedAttributes(group)).run();
    onClose();
  };

  const move = (to: number) => {
    const next = Math.max(0, Math.min(to, shown.length - 1));
    setAt(next);
    if (shown[next]) document.getElementById(optionId(shown[next]))?.scrollIntoView?.({ block: 'nearest' });
  };
  const onSearchKey = (event: KeyboardEvent) => {
    // Enter and the arrows belong to the input method while it's composing.
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'ArrowDown') move(at + 1);
    else if (event.key === 'ArrowUp') move(at - 1);
    else if (event.key === 'Enter' && active) insert(active);
    else return;
    event.preventDefault();
  };

  return createPortal(
    // Pinned to the visible part of the screen while a keyboard is up.
    <div className="group-picker-overlay" style={viewportBox} {...backdrop}>
      <div ref={dialogRef} className="group-picker" role="dialog" aria-modal="true" aria-label="Insert a diagram">
        <header className="group-picker-header">
          <h3>
            <Icon icon={Shapes} size={16} /> Insert a diagram
          </h3>
          <button ref={closeRef} type="button" className="group-picker-close" onClick={onClose} aria-label="Close">
            ×
          </button>
        </header>
        <div className="group-picker-body">
          {choices.length === 0 ? (
            <p className="group-picker-empty">
              This document has no groups yet. Select the shapes you want to show on the canvas, then choose Insert in
              writing.
            </p>
          ) : (
            <>
              <input
                type="text"
                className="group-picker-filter"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setAt(0);
                }}
                onKeyDown={onSearchKey}
                placeholder="Search groups…"
                aria-label="Search groups"
                role="combobox"
                aria-expanded={shown.length > 0}
                aria-controls={listId}
                aria-autocomplete="list"
                aria-activedescendant={active && optionId(active)}
                autoFocus
              />
              {shown.length === 0 && <p className="group-picker-noresults">No matching groups.</p>}
              <ul id={listId} className="group-picker-list" role="listbox" aria-label="Groups">
                {shown.map((choice, index) => (
                  <li
                    key={choice.group.id}
                    id={optionId(choice)}
                    role="option"
                    aria-selected={choice === active}
                    className="group-picker-item"
                    onClick={() => insert(choice)}
                    onMouseMove={() => setAt(index)}
                  >
                    {choice.group.layerColor && (
                      <span className="group-picker-color" style={{ backgroundColor: choice.group.layerColor }} aria-hidden="true" />
                    )}
                    <span className="group-picker-name">{groupDisplayName(choice.group)}</span>
                    {manyPages && <span className="group-picker-page">{readPageLabel('canvas', choice.pageId)}</span>}
                  </li>
                ))}
              </ul>
              {active && <Preview key={active.group.id} groupId={active.group.id} />}
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

function Preview({ groupId }: { groupId: string }) {
  const { url } = useGroupImage(useGroupSource(groupId).source, 'app');
  return <div className="group-picker-preview">{url && <img src={url} alt="" />}</div>;
}
