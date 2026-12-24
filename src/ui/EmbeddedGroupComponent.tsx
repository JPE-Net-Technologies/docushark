/**
 * A diagram in the writing: a picture of a group of shapes from the canvas,
 * kept as the shapes are. Selecting it (or resting the pointer on it) offers
 * the way to the diagram itself, and so does a double-click.
 */
import { useRef, type MouseEvent, type ReactNode } from 'react';
import { Selection, TextSelection } from '@tiptap/pm/state';
import { NodeViewWrapper } from '@tiptap/react';
import type { NodeViewProps } from '@tiptap/react';
import { PencilRuler } from 'lucide-react';
import { device } from '../platform/device';
import { leaveCaret } from '../tiptap/diagramPlace';
import { groupDisplayName } from './embeddedGroups';
import { Icon } from './icons';
import { showGroup } from './pages/showShape';
import { useEditorEditable } from './useEditorEditable';
import { useGroupImage, useGroupSource } from './useGroupImage';
import './EmbeddedGroupComponent.css';

export function EmbeddedGroupComponent(props: NodeViewProps) {
  // An edit can hand this view another diagram's node: keyed, it starts afresh.
  return (
    <NodeViewWrapper className="embedded-group-wrapper">
      <EmbeddedGroup key={String(props.node.attrs['groupId'])} {...props} />
    </NodeViewWrapper>
  );
}

function EmbeddedGroup({ node, selected, editor, getPos }: NodeViewProps) {
  const { source, gone } = useGroupSource(node.attrs['groupId'] as string | null);
  const { url, width, height, failed } = useGroupImage(source);
  const editable = useEditorEditable(editor);
  const className = `embedded-group${selected ? ' embedded-group-selected' : ''}`;
  const pressedOpen = useRef(false);

  if (gone) {
    const remove = () => {
      const at = getPos();
      if (at === undefined) return;
      const { tr } = editor.state;
      tr.delete(at, at + node.nodeSize);
      // Removed while selected, it would leave the next diagram selected instead, for the next letter typed to replace.
      if (!(tr.selection instanceof TextSelection)) {
        const place = tr.doc.resolve(at);
        leaveCaret(tr, at, Selection.findFrom(place, -1, true) ?? Selection.findFrom(place, 1, true));
      }
      editor.view.dispatch(tr);
      // This button had the focus, and goes with it: undo works from the writing. On a touch screen that would bring up the keyboard.
      if (!device.isTouch()) editor.commands.focus(null, { scrollIntoView: false });
    };
    const name = (node.attrs['groupName'] as string | null) || 'This diagram';
    return (
      <Notice className={className} text={`${name} is no longer a group on the canvas: it was deleted or ungrouped. Undoing that brings it back.`}>
        {editable && (
          <button type="button" className="embedded-group-action" onClick={remove}>
            Remove it from the writing
          </button>
        )}
      </Notice>
    );
  }
  if (!source) return <div className={`${className} embedded-group-waiting`} contentEditable={false} />;

  const open = () => showGroup(source.pageId, source.group.id);
  /**
   * A tap shows the bar as it ends, so its click can land on this button though
   * the finger came down on the picture. That tap selects it, as any other does.
   * A press anywhere on the picture forgets one on the button that was let go
   * elsewhere: the button's own comes after it.
   */
  const clickOpen = (event: MouseEvent) => {
    const meant = pressedOpen.current || event.detail === 0;
    pressedOpen.current = false;
    const at = getPos();
    if (meant || at === undefined) open();
    else editor.commands.setNodeSelection(at);
  };
  const openButton = (
    <button type="button" className="embedded-group-action" onPointerDown={() => (pressedOpen.current = true)} onClick={clickOpen}>
      <Icon icon={PencilRuler} size={14} /> Open diagram
    </button>
  );
  const name = source.group.name || source.group.label;
  if (width === 0 || failed) {
    const why = failed ? 'couldn’t be drawn.' : 'is hidden on the canvas, so there’s nothing to show here.';
    return <Notice className={className} text={`${name || 'This diagram'} ${why}`}>{openButton}</Notice>;
  }

  const alt = name ? `Diagram: ${name}` : 'Diagram';
  // Its own size, shrunk to the text's width (CSS) and to most of the screen's height.
  const size = { width: `min(${width}px, ${((85 * width) / height).toFixed(2)}vh)`, aspectRatio: `${width} / ${height}` };
  return (
    <div className={className} contentEditable={false} onPointerDownCapture={() => (pressedOpen.current = false)} onDoubleClick={open}>
      {url ? (
        <img src={url} alt={alt} className="embedded-group-image" style={size} draggable={false} />
      ) : (
        <div role="img" aria-label={alt} className="embedded-group-image" style={size} />
      )}
      <div className="embedded-group-bar">
        <span className="embedded-group-name">{groupDisplayName(source.group)}</span>
        {openButton}
      </div>
    </div>
  );
}

/** What stands in for a picture there can't be, and what to do about it. */
function Notice({ className, text, children }: { className: string; text: string; children: ReactNode }) {
  return (
    <div className={`${className} embedded-group-notice`} contentEditable={false}>
      <p>{text}</p>
      {children}
    </div>
  );
}
