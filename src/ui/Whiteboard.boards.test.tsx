/** The notes the Whiteboard shows on each of its boards, and what's written when one is typed in. */
import { afterEach, beforeEach, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Whiteboard } from './Whiteboard';
import { useWhiteboardStore } from '../store/whiteboardStore';
import type { WhiteboardState } from '../types/Whiteboard';

const store = () => useWhiteboardStore.getState();
const open = (whiteboard: object) => act(() => store().loadSnapshot({ ...whiteboard, isVisible: true } as WhiteboardState));
const onScreen = () => [...document.querySelectorAll('.note-content')].map((note) => note.innerHTML);
/** Every board's notes, in the order of the tabs. */
const written = () => store().boardOrder.map((id) => Object.values(store().boards[id]!.notes).map((note) => note.content));
const type = (more: string) =>
  act(() => {
    const note = document.querySelector('.note-content')!;
    note.innerHTML += more;
    fireEvent.input(note);
  });

beforeEach(() => store().reset());
afterEach(() => {
  cleanup();
  store().reset();
});

it('keeps a duplicated board’s notes apart from the first’s, though their ids are the same', () => {
  open({ boards: { b: { name: 'Shopping', notes: { n: { content: 'Rope' } } } } });
  render(<Whiteboard />);
  fireEvent.contextMenu(screen.getByText('Shopping'));
  fireEvent.click(screen.getByText('Duplicate'));
  type(', 20 m');
  expect(written()).toEqual([['Rope'], ['Rope, 20 m']]);

  // Back on the first: its own note is shown, and it's the one that's written.
  fireEvent.click(screen.getByText('Shopping'));
  expect(onScreen()).toEqual(['Rope']);
  type('!');
  expect(written()).toEqual([['Rope!'], ['Rope, 20 m']]);
});

it('shows a note from a file written by hand, which says nothing of its colour, size or place', () => {
  open({ boards: { b: { notes: { n: { content: 'By hand' } } } } });
  render(<Whiteboard />);
  expect(onScreen()).toEqual(['By hand']);
});
