/**
 * What the selection bar offers for a diagram: grouping the shapes, naming the
 * group, and showing it in the writing.
 */
import { useEffect, useRef, useState } from 'react';
import { BookImage, Group, Ungroup } from 'lucide-react';
import { commandShortcut, getAllCommands } from '../../engine/CommandRegistry';
import { groupableSelection, renameGroup } from '../../engine/groupCommands';
import { isGroup, type GroupShape, type Shape } from '../../shapes/Shape';
import { canInsertInWriting, insertInWriting } from '../insertInWriting';
import { focusCanvas } from '../layout/focusRegions';
import { tip } from '../TooltipLayer';

/** Run a command whose button may go with it, and leave the canvas its shortcuts (undo, first of all). */
function run(id: string) {
  getAllCommands().find((command) => command.id === id)?.execute();
  focusCanvas();
}

export function GroupTools({ selected }: { selected: Shape[] }) {
  const only = selected.length === 1 ? selected[0]! : null;
  const group = only && isGroup(only) ? only : null;
  if (!group && groupableSelection().length < 2) return null;

  return (
    <>
      <span className="selection-bar-divider" aria-hidden="true" />
      {group ? (
        <>
          <GroupName key={group.id} group={group} />
          <button
            type="button"
            className="selection-bar-profile"
            aria-label="Ungroup"
            onClick={() => run('edit.ungroup')}
            {...tip('Ungroup', commandShortcut('edit.ungroup'))}
          >
            <Ungroup size={16} aria-hidden="true" />
          </button>
        </>
      ) : (
        <button
          type="button"
          className="selection-bar-profile"
          aria-label="Group"
          onClick={() => run('edit.group')}
          {...tip('Group', commandShortcut('edit.group'), 'Move and name these shapes as one.')}
        >
          <Group size={16} aria-hidden="true" />
        </button>
      )}
      {canInsertInWriting() && (
        <button
          type="button"
          className="selection-bar-more selection-bar-insert"
          onClick={(event) => {
            // A double-click is one diagram, not two; nor does Space, pressed next, add another.
            if (event.detail < 2) void insertInWriting();
            focusCanvas();
          }}
          {...tip('Insert in writing', undefined, 'Show this diagram in the text. It changes there when you change it here.')}
        >
          <BookImage size={16} aria-hidden="true" /> Insert in writing
        </button>
      )}
    </>
  );
}

function GroupName({ group }: { group: GroupShape }) {
  const [editing, setEditing] = useState(false);
  if (editing) return <GroupNameInput group={group} onClose={() => setEditing(false)} />;
  return (
    <button
      type="button"
      className="selection-bar-more selection-bar-name"
      onClick={() => setEditing(true)}
      {...tip(group.name || 'Name this group', undefined, 'The name finds it in Layers and in the writing. It isn’t drawn.')}
    >
      {group.name || 'Name this group'}
    </button>
  );
}

/** Saves as it closes, however it closes: Enter, a click on the canvas, another selection. Escape doesn't. */
function GroupNameInput({ group, onClose }: { group: GroupShape; onClose: () => void }) {
  const [name, setName] = useState(group.name ?? '');
  // What to save: nothing until it's typed in, so a name someone else gives it meanwhile stays.
  const typed = useRef<string | null>(null);
  useEffect(
    () => () => {
      if (typed.current !== null) renameGroup(group.id, typed.current);
    },
    [group.id],
  );

  const close = (keep: boolean) => {
    if (!keep) typed.current = null;
    onClose();
    // The canvas hears its shortcuts only while it has focus (DSK-214).
    focusCanvas();
  };
  return (
    <input
      type="text"
      className="selection-bar-name-input"
      aria-label="Group name"
      placeholder="Name this group"
      value={name}
      autoFocus
      onFocus={(event) => event.target.select()}
      onChange={(event) => {
        typed.current = event.target.value;
        setName(event.target.value);
      }}
      onBlur={onClose}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Enter') close(true);
        if (event.key === 'Escape') close(false);
      }}
    />
  );
}
