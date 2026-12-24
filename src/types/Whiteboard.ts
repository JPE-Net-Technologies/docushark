/**
 * Whiteboard type definitions for sticky notes and boards.
 *
 * The whiteboard is a document-global overlay for idea tracking and brainstorming.
 * Notes are NOT canvas shapes - they're separate UI elements for quick drafting.
 * Supports multiple named boards, each with its own set of notes.
 */

/**
 * Default sticky note color (hex).
 */
export const DEFAULT_NOTE_COLOR = '#fef3c7';

/**
 * Preset colors for the note color picker.
 * Curated pastels + a few deeper tones for variety.
 */
export const NOTE_PRESET_COLORS = [
  '#fef3c7', // Amber 100
  '#fde68a', // Amber 200
  '#fce7f3', // Pink 100
  '#fecaca', // Red 200
  '#dbeafe', // Blue 100
  '#bfdbfe', // Blue 200
  '#d1fae5', // Emerald 100
  '#a7f3d0', // Emerald 200
  '#ffedd5', // Orange 100
  '#fed7aa', // Orange 200
  '#e9d5ff', // Violet 100
  '#cffafe', // Cyan 100
  '#f1f5f9', // Slate 100
  '#e2e8f0', // Slate 200
  '#fef9c3', // Yellow 100
  '#1e293b', // Slate 800 — dark option
];

/**
 * A single sticky note on the whiteboard.
 */
export interface WhiteboardNote {
  /** Unique note identifier */
  id: string;
  /** X position in pixels from left */
  x: number;
  /** Y position in pixels from top */
  y: number;
  /** Width in pixels */
  width: number;
  /** Height in pixels */
  height: number;
  /** Note background color (hex string) */
  color: string;
  /** HTML content (allowed: b, i, u, s, br, strong, em, strike) */
  content: string;
  /** Z-index for stacking order */
  zIndex: number;
  /** Timestamp when created */
  createdAt: number;
  /** Timestamp when last modified */
  modifiedAt: number;
}

/**
 * A whiteboard board — a named collection of sticky notes.
 */
export interface WhiteboardBoard {
  /** Unique board identifier */
  id: string;
  /** Display name */
  name: string;
  /** All notes keyed by ID */
  notes: Record<string, WhiteboardNote>;
  /** Note IDs in z-order (first = bottom) */
  noteOrder: string[];
  /** Timestamp when created */
  createdAt: number;
}

/**
 * Whiteboard state stored in a document.
 *
 * Multi-board format. For backwards compatibility, loadSnapshot
 * auto-migrates the old single-board format (root `notes`/`noteOrder`).
 */
export interface WhiteboardState {
  /** All boards keyed by ID */
  boards: Record<string, WhiteboardBoard>;
  /** Board IDs in display order */
  boardOrder: string[];
  /** Currently active board ID */
  activeBoardId: string | null;
  /** Whether the whiteboard overlay is visible. Not part of a document, which stores `false`. */
  isVisible: boolean;
  /**
   * The notes that were deleted, by {@link noteKey}, and when: notes don't
   * sync, so another copy of the document can still have them.
   */
  deletedNotes?: Record<string, number>;
}

/**
 * Legacy single-board snapshot format (pre-multi-board).
 * Used only for backwards-compatible migration in {@link withBoards}.
 */
export interface LegacyWhiteboardSnapshot {
  notes?: Record<string, WhiteboardNote>;
  noteOrder?: string[];
  isVisible?: boolean;
}

/** A note among all the boards': a duplicated board's notes keep their ids. */
export const noteKey = (boardId: string, noteId: string): string => `${boardId}/${noteId}`;

/** Every note on the boards. */
const notesOn = (boards: WhiteboardState['boards']) =>
  Object.entries(boards).flatMap(([boardId, board]) =>
    Object.entries(board.notes).map(([id, note]) => ({ board, id, note, key: noteKey(boardId, id) })),
  );

/** When a note was last changed. One that doesn't say comes before any that does. */
const changedAt = (note: WhiteboardNote | undefined): number => (note && Number.isFinite(note.modifiedAt) ? note.modifiedAt : 0);

/**
 * The time of a change to a note, or of its deletion, made now. It's always
 * after the note's last change, which may be from a device whose clock is ahead.
 */
export const timeAfter = (note: WhiteboardNote | undefined): number => Math.max(Date.now(), changedAt(note) + 1);

/** Whether a note was deleted after its last change. One changed on another device at that very moment is kept. */
const isDeleted = (note: WhiteboardNote, deletedAt: number | undefined): boolean => deletedAt !== undefined && deletedAt > changedAt(note);

/** The deletions in all of these, each at its latest time. What isn't a time is left out. */
function joinDeletions(...records: WhiteboardState['deletedNotes'][]): Record<string, number> {
  const joined = new Map<string, number>();
  for (const [key, at] of records.flatMap((record) => Object.entries(record ?? {}))) {
    if (Number.isFinite(at)) joined.set(key, Math.max(at, joined.get(key) ?? at));
  }
  return Object.fromEntries(joined);
}

/** A whiteboard's list of deleted notes: nothing at all when there are none. */
export const withDeletions = (deletedNotes: Record<string, number>): Pick<WhiteboardState, 'deletedNotes'> =>
  Object.keys(deletedNotes).length > 0 ? { deletedNotes } : {};

/**
 * The most deletions a document stores of notes that no other copy is known to
 * have, so that they don't add up for as long as it's used. A copy that hasn't
 * been seen can still bring back a note deleted before those.
 */
export const MAX_DELETED_NOTES = 1000;

/** The deletions a document stores: all those of notes that another copy may have, and the latest of the rest. */
export function deletionsToStore(
  deleted: Record<string, number> | undefined,
  mayBeElsewhere: (key: string) => boolean,
): Pick<WhiteboardState, 'deletedNotes'> {
  let rest = 0;
  const latestFirst = Object.entries(deleted ?? {}).sort(([, a], [, b]) => b - a);
  return withDeletions(Object.fromEntries(latestFirst.filter(([key]) => mayBeElsewhere(key) || ++rest <= MAX_DELETED_NOTES)));
}

/** What's stored there, when it's an object, and an empty one otherwise. */
const asObject = (stored: unknown): object => (typeof stored === 'object' && stored !== null ? stored : {});

/** The objects stored by id, without anything else that's stored among them. */
const storedIn = <T>(stored: unknown): [id: string, item: Partial<T>][] =>
  Object.entries(asObject(stored)).filter(([, item]) => typeof item === 'object' && item !== null);

/** The ids of these in their stored order, each once, and after them any that the order leaves out. */
function inOrder(order: unknown, items: object): string[] {
  const ids = new Set(Object.keys(items));
  const listed = Array.isArray(order) ? order.filter((id) => ids.has(id)) : [];
  return [...new Set([...listed, ...ids])];
}

/** A note with all it takes to show it. A time it doesn't have stays out: it would say it was changed just now. */
function wholeNote(id: string, stored: Partial<WhiteboardNote>): WhiteboardNote {
  const { createdAt: _created, modifiedAt: _modified, ...usual } = createNote(id, 0, 0);
  const missing = Object.entries(usual).filter(([key, value]) => typeof stored[key as keyof WhiteboardNote] !== typeof value);
  return { ...stored, ...Object.fromEntries(missing) } as WhiteboardNote;
}

/** A board with a name for its tab, and all its notes in its order. `position`: where it comes, for one without a name. */
function wholeBoard(id: string, stored: Partial<WhiteboardBoard>, position: number): WhiteboardBoard {
  const name = typeof stored.name === 'string' && stored.name ? stored.name : `Board ${position}`;
  const notes = Object.fromEntries(storedIn<WhiteboardNote>(stored.notes).map(([noteId, note]) => [noteId, wholeNote(noteId, note)]));
  return { ...createBoard(id, name), ...stored, id, name, notes, noteOrder: inOrder(stored.noteOrder, notes) };
}

/**
 * What a document has stored, in the multi-board format, with what's missing
 * from it filled in: a file written by hand or by another program can leave
 * out an order, a board's notes or a note's colour, and such a document still
 * opens. A note it still has isn't deleted, whatever it says.
 */
export function withBoards(snapshot: WhiteboardState | LegacyWhiteboardSnapshot): WhiteboardState {
  const { notes, noteOrder, ...modern } = asObject(snapshot) as Partial<WhiteboardState & LegacyWhiteboardSnapshot>;
  const hasOneBoard = !modern.boards && (notes !== undefined || noteOrder !== undefined);
  const stored = storedIn<WhiteboardBoard>(hasOneBoard ? { 'migrated-board': { notes, noteOrder } } : modern.boards);
  // There's always a board to write on.
  const boards =
    stored.length > 0
      ? Object.fromEntries(stored.map(([id, board], index) => [id, wholeBoard(id, board, index + 1)]))
      : createEmptyWhiteboardState().boards;
  const boardOrder = inOrder(modern.boardOrder, boards);
  const activeBoardId = boardOrder.find((id) => id === modern.activeBoardId) ?? boardOrder[0] ?? null;
  const deletedNotes = joinDeletions(modern.deletedNotes);
  for (const { key } of notesOn(boards)) delete deletedNotes[key];
  return { ...modern, boards, boardOrder, activeBoardId, isVisible: modern.isVisible === true, deletedNotes };
}

/** The notes of a whiteboard, on any of its boards, by {@link noteKey}. */
export const noteKeys = (whiteboard: WhiteboardState | undefined): string[] =>
  whiteboard ? notesOn(withBoards(whiteboard).boards).map(({ key }) => key) : [];

/**
 * This device's notes and those in another copy of the document, put together.
 * Where both have a note, the one changed last is kept. One deleted in either
 * after its last change is gone, and stays on the list of deleted notes for the
 * next copy; one changed since is kept, and leaves that list.
 */
export function mergeNotes(theirs: WhiteboardState | undefined, mine: WhiteboardState | undefined): WhiteboardState | undefined {
  if (!theirs || !mine) return mine ?? theirs;
  const from = withBoards(theirs);
  const { deletedNotes, ...merged } = withBoards(mine);
  const deleted = joinDeletions(from.deletedNotes, deletedNotes);
  for (const boardId of from.boardOrder) {
    const { notes, noteOrder, ...board } = from.boards[boardId]!;
    for (const id of noteOrder) {
      const note = notes[id]!;
      if (isDeleted(note, deleted[noteKey(boardId, id)])) continue;
      if (!merged.boards[boardId]) {
        merged.boards[boardId] = { ...board, notes: {}, noteOrder: [] };
        merged.boardOrder.push(boardId);
      }
      const into = merged.boards[boardId];
      const here = into.notes[id];
      if (here && changedAt(here) >= changedAt(note)) continue;
      if (!here) into.noteOrder.push(id);
      into.notes[id] = note;
    }
  }
  for (const { board, id, note, key } of notesOn(merged.boards)) {
    if (isDeleted(note, deleted[key])) {
      delete board.notes[id];
      board.noteOrder = board.noteOrder.filter((other) => other !== id);
    } else {
      delete deleted[key];
    }
  }
  return { ...merged, ...withDeletions(deleted) };
}

/** Whether another copy of the document has a note that was deleted from this one: on its own, it would bring it back. */
export function bringsBackNotes(theirs: WhiteboardState | undefined, mine: WhiteboardState | undefined): boolean {
  if (!theirs || !mine) return false;
  const { deletedNotes = {} } = withBoards(mine);
  return notesOn(withBoards(theirs).boards).some(({ note, key }) => isDeleted(note, deletedNotes[key]));
}

/**
 * Default dimensions for new notes.
 */
export const DEFAULT_NOTE_WIDTH = 200;
export const DEFAULT_NOTE_HEIGHT = 150;
export const MIN_NOTE_WIDTH = 100;
export const MIN_NOTE_HEIGHT = 80;

/**
 * Create a new whiteboard board with default values.
 */
export function createBoard(id: string, name: string): WhiteboardBoard {
  return {
    id,
    name,
    notes: {},
    noteOrder: [],
    createdAt: Date.now(),
  };
}

/**
 * Create a new empty whiteboard state with a single default board.
 */
export function createEmptyWhiteboardState(): WhiteboardState {
  const defaultBoard = createBoard('board-1', 'Board 1');
  return {
    boards: { [defaultBoard.id]: defaultBoard },
    boardOrder: [defaultBoard.id],
    activeBoardId: defaultBoard.id,
    isVisible: false,
  };
}

/**
 * Create a new note with default values.
 */
export function createNote(
  id: string,
  x: number,
  y: number,
  color: string = DEFAULT_NOTE_COLOR
): WhiteboardNote {
  const now = Date.now();
  return {
    id,
    x,
    y,
    width: DEFAULT_NOTE_WIDTH,
    height: DEFAULT_NOTE_HEIGHT,
    color,
    content: '',
    zIndex: 1,
    createdAt: now,
    modifiedAt: now,
  };
}

/**
 * Sanitize note content to only allow safe HTML tags.
 * Allowed: <b>, <i>, <u>, <s>, <br>, <strong>, <em>, <strike>
 */
export function sanitizeNoteContent(html: string): string {
  let sanitized = html
    .replace(/<script[^>]*>.*?<\/script>/gi, '')
    .replace(/<style[^>]*>.*?<\/style>/gi, '')
    .replace(/on\w+\s*=/gi, '');

  sanitized = sanitized.replace(/<(\/?)[^>]+>/gi, (match) => {
    const tagMatch = match.match(/<(\/?)(\w+)/);
    if (tagMatch) {
      const tag = tagMatch[2]?.toLowerCase();
      if (tag && ['b', 'i', 'u', 's', 'br', 'strong', 'em', 'strike'].includes(tag)) {
        return match;
      }
    }
    return '';
  });

  return sanitized;
}
