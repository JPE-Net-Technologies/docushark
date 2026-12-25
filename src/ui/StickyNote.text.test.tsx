/**
 * A note's text is stored as HTML and comes with the document: from a colleague,
 * an import, another device. A note shows it as formatted text and nothing more.
 * It also shows newer text that arrives while it's on screen. Before, it kept the
 * old text, and the next letter typed stored that over the newer one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { StickyNote } from './StickyNote';
import { useWhiteboardStore } from '../store/whiteboardStore';

let id = '';

beforeEach(() => {
  // jsdom has no formatting commands, which light the note's buttons.
  document.queryCommandState = () => false;
  useWhiteboardStore.getState().reset();
  useWhiteboardStore.getState().addBoard('Ideas');
  id = useWhiteboardStore.getState().addNote(40, 40);
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(document, 'queryCommandState');
  useWhiteboardStore.getState().reset();
});

const store = (content: string) => act(() => useWhiteboardStore.getState().setNoteContent(id, content));
const stored = () => {
  const { boards, activeBoardId } = useWhiteboardStore.getState();
  return boards[activeBoardId!]!.notes[id]!.content;
};
const text = () => document.querySelector('.note-content') as HTMLElement;
const type = (html: string) => {
  text().innerHTML = html;
  fireEvent.input(text());
};

describe('the text of a note', () => {
  it('shows with its formatting', () => {
    store('Buy <b>rope</b><ul><li>20 m</li></ul>');
    render(<StickyNote id={id} />);
    expect(text().innerHTML).toBe('Buy <b>rope</b><ul><li>20 m</li></ul>');
  });

  it.each([false, true])('shows only what a note may hold (read-only: %s)', (readOnly) => {
    store('Buy <img src="x" onerror="void 0"><a href="javascript:void 0" onclick="void 0">rope</a><script>void 0</script><iframe></iframe>');
    render(<StickyNote id={id} readOnly={readOnly} />);
    expect(text().innerHTML).toBe('Buy <img><a>rope</a>');
  });

  it('is what was typed, and typing leaves the caret alone', () => {
    render(<StickyNote id={id} />);
    text().innerHTML = 'Buy <b>rope</b>';
    const typed = text().firstChild;
    fireEvent.input(text());
    expect(stored()).toBe('Buy <b>rope</b>');
    expect(text().firstChild).toBe(typed);
  });

  it('changes when newer text arrives, and the next letter goes on from that', () => {
    store('Buy rope');
    render(<StickyNote id={id} />);
    type('Buy rope!');
    store('Buy rope, 20 m');
    expect(text().innerHTML).toBe('Buy rope, 20 m');
    type(`${text().innerHTML}, blue`);
    expect(stored()).toBe('Buy rope, 20 m, blue');
  });

  it('can become empty, and go back to what was typed before', () => {
    render(<StickyNote id={id} />);
    type('Buy rope');
    store('');
    expect(text().innerHTML).toBe('');
    store('Buy rope');
    expect(text().innerHTML).toBe('Buy rope');
  });

  it('shows again when the note comes back', () => {
    store('Buy rope');
    render(<StickyNote id={id} />);
    const before = useWhiteboardStore.getState().getSnapshot();
    act(() => useWhiteboardStore.getState().deleteNote(id));
    expect(text()).toBeNull();
    act(() => useWhiteboardStore.getState().loadSnapshot(before));
    expect(text().innerHTML).toBe('Buy rope');
  });

  it.each([
    'https://example.com/tides',
    ' https://example.com/tides',
    'https:example.com/tides',
  ])('opens a link beside the document while it can’t be edited, and follows none while it can: “%s”', (href) => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    store(`Tides: <a href="${href}"><b>the table</b></a>`);
    const { rerender } = render(<StickyNote id={id} />);
    const click = () => fireEvent.click(text().querySelector('b')!);
    // A browser follows no link in text that can be edited. jsdom does.
    document.addEventListener('click', (e) => e.preventDefault(), { once: true });
    click();
    expect(open).not.toHaveBeenCalled();
    rerender(<StickyNote id={id} readOnly />);
    expect(click()).toBe(false); // the document would have gone to the link itself
    expect(open).toHaveBeenCalledExactlyOnceWith('https://example.com/tides', '_blank', 'noopener,noreferrer');
    open.mockRestore();
  });

  it.each(['#tides', ' #tides'])('leaves a link within the page to the browser: “%s”', (href) => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    store(`<a href="${href}"><b>below</b></a>`);
    render(<StickyNote id={id} readOnly />);
    expect(fireEvent.click(text().querySelector('b')!)).toBe(true);
    expect(open).not.toHaveBeenCalled();
    open.mockRestore();
  });

  it('puts the caret at the end when it changes under someone typing, and only then', () => {
    render(<StickyNote id={id} />);
    store('Buy rope');
    expect(window.getSelection()?.rangeCount ?? 0).toBe(0);
    act(() => text().focus());
    store('Buy rope, 20 m');
    const selection = window.getSelection()!;
    expect(selection.isCollapsed).toBe(true);
    expect(selection.anchorNode).toBe(text());
    expect(selection.anchorOffset).toBe(text().childNodes.length);
  });
});
