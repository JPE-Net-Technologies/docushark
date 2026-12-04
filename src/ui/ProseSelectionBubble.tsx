/**
 * Formatting that comes to the text (DSK-200): selecting prose shows a small
 * bar above the selection with bold, italic, underline, strikethrough, two
 * heading levels, highlight, link and clear. Built on Tiptap's BubbleMenu.
 *
 * It stays away from code blocks (formatting doesn't apply there), from node
 * and cell selections (an image or a table has its own tab), from text that
 * can't be edited, and from phones (the phone bar covers it, and the panel
 * doesn't mount it there). Appearance > Writing turns it off.
 *
 * Every control is a single press: a menu would open outside the bubble, and
 * the bubble hides when the editor loses focus to it.
 */
import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { BubbleMenu } from '@tiptap/react';
import type { Editor } from '@tiptap/core';
import { TextSelection, type EditorState } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { useTiptapEditor } from './TiptapEditorContext';
import { useUIPreferencesStore } from '../store/uiPreferencesStore';
import { useBreakpoint } from './layout/useBreakpoint';
import { formatCombo } from '../engine/keybindings';
import { InsertLinkDialog } from './InsertLinkDialog';
import { BUBBLE_SECTIONS, bubbleEntries, labelOn, tipOn, type FormatUi } from './formatCatalogue';
import { ICON } from './icons';
import { tip } from './TooltipLayer';
import './DocumentEditorToolbar.css';
import './ProseSelectionBubble.css';

/** The bubble's one-press highlight: the highlight palette's first tint (declared with its button in the catalogue). */
export { BUBBLE_HIGHLIGHT } from './formatCatalogue';

/**
 * Where the bubble may sit before it flips below the selection. With a mouse,
 * inside the editor: on the first lines it flips below rather than cover the
 * ribbon. On a touch screen, inside the screen (DSK-305): there the system's
 * own edit menu (iOS's Copy, Paste…) sits beside the selection too, and the
 * two met only where the bubble flipped below, on the first line. So it stays
 * above, as on every other line, unless the selection is at the very top.
 */
export function bubbleFlipBoundary(touch: boolean, dom: Element): Element | 'clippingParents' {
  if (touch) return 'clippingParents';
  return dom.closest('.tiptap-editor') ?? 'clippingParents';
}

interface BubbleContext {
  editor: Editor;
  view: EditorView;
  state: EditorState;
  from: number;
  to: number;
}

/** Show for a non-empty text selection in focused, editable prose, outside code. */
export function shouldShowBubble({ editor, view, state, from, to }: BubbleContext): boolean {
  if (!editor.isEditable || from === to) return false;
  if (!(state.selection instanceof TextSelection)) return false;
  if (editor.isActive('codeBlock')) return false;
  return view.hasFocus();
}

function BubbleButton({ label, tipText, keys, active, onPress, children }: { label: string; tipText?: string | undefined; keys?: string | undefined; active?: boolean; onPress: () => void; children: ReactNode }) {
  return (
    <button type="button" className={`document-editor-toolbar-btn${active ? ' active' : ''}`} onClick={onPress} {...tip(tipText ?? label, keys)} aria-label={label} aria-pressed={active}>
      {children}
    </button>
  );
}

export function ProseSelectionBubble() {
  const editor = useTiptapEditor();
  const enabled = useUIPreferencesStore((s) => s.appearancePrefs.selectionBubble);
  const [showLinkDialog, setShowLinkDialog] = useState(false);
  const [, rerender] = useState(0);
  const { isTouch } = useBreakpoint();

  // The buttons show what the selection already has.
  useEffect(() => {
    if (!editor) return undefined;
    const update = () => rerender((n) => n + 1);
    editor.on('transaction', update);
    return () => {
      editor.off('transaction', update);
    };
  }, [editor]);

  if (!editor || !enabled) return null;
  // What a bubble tool can ask of the bubble (DSK-255).
  const bubbleUi: FormatUi = { openLink: () => setShowLinkDialog(true) };

  return (
    <>
      {/* The menu's plugin moves its element into tippy's popper on <body>, and
          React only hears events inside the containers it renders into: drawn
          in place, every press on the bubble was dropped. So it renders through
          a portal to <body>.
          React must never be the one to remove the moved element either: on
          unmount (the setting turned off, the panel going away) React removes
          only this wrapper, still where React put it, and the plugin's cleanup
          disposes of the moved element. Without the wrapper, unmounting threw
          "removeChild: not a child of this node". */}
      {createPortal(
      <div className="prose-bubble-host">
      <BubbleMenu
        editor={editor}
        shouldShow={shouldShowBubble}
        tippyOptions={{
          duration: 120,
          placement: 'top',
          maxWidth: 'none',
          appendTo: () => document.body,
          popperOptions: {
            modifiers: [{ name: 'flip', options: { boundary: bubbleFlipBoundary(isTouch, editor.view.dom) } }],
          },
        }}
      >
        {/* Pressing a button mustn't take focus from the text: the selection would go. */}
        <div className="prose-bubble" role="toolbar" aria-label="Format selection" onMouseDown={(e) => e.preventDefault()}>
          {BUBBLE_SECTIONS.map((section, index) => (
            <Fragment key={section}>
              {index > 0 && <span className="prose-bubble__divider" aria-hidden="true" />}
              {bubbleEntries(section).map((entry) => {
                const Icon = entry.icon;
                return (
                  <BubbleButton
                    key={entry.id}
                    label={labelOn(entry, 'bubble')}
                    tipText={tipOn(entry, 'bubble')}
                    keys={entry.shortcut ? formatCombo(entry.shortcut) : undefined}
                    active={!!entry.isActive?.(editor)}
                    onPress={() => entry.run(editor, bubbleUi)}
                  >
                    <Icon {...ICON} />
                  </BubbleButton>
                );
              })}
            </Fragment>
          ))}
        </div>
      </BubbleMenu>
      </div>,
      document.body,
      )}
      {showLinkDialog && <InsertLinkDialog editor={editor} onClose={() => setShowLinkDialog(false)} />}
    </>
  );
}
