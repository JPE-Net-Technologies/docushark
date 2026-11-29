/**
 * The page keys (JP-357, DSK-263): every page in print order, writing pages
 * then diagrams, from the current page, each opened in the view it needs; and
 * F2, which renames the current page.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { canRenameCurrentPage, navigateActivePage } from './pageNavigation';
import { findShortcutConflicts, getAllCommands } from './CommandRegistry';
import { usePageStore } from '../store/pageStore';
import { useRichTextPagesStore } from '../store/richTextPagesStore';
import { useDocumentStore } from '../store/documentStore';
import { usePendingPageDeletes } from '../store/pendingPageDeleteStore';
import { useSessionStore } from '../store/sessionStore';
import { useUIPreferencesStore } from '../store/uiPreferencesStore';

const prose = () => useRichTextPagesStore.getState();
const canvas = () => usePageStore.getState();
const session = () => useSessionStore.getState();

let c1 = '';
let c2 = '';

beforeEach(() => {
  Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
  usePendingPageDeletes.setState({ pending: {} });
  useUIPreferencesStore.getState().setDefaultLayout('relaxed');
  session().setRelaxedFocus('write');
  useSessionStore.setState({ lastSurface: null, editorFullscreen: false });
  useRichTextPagesStore.setState({ pages: {}, pageOrder: [], activePageId: null });
  prose().createPage('One', undefined, 'p1');
  prose().createPage('Two', undefined, 'p2');
  prose().setActivePage('p1');
  canvas().reset();
  useDocumentStore.getState().clear();
  c1 = canvas().createPage('Flow');
  c2 = canvas().createPage('Sequence');
});

afterEach(() => {
  Object.defineProperty(window, 'innerWidth', { value: 1024, configurable: true });
});

describe('navigateActivePage', () => {
  it('walks the writing pages, then on into the diagrams, switching the view', () => {
    navigateActivePage('next');
    expect(prose().activePageId).toBe('p2');
    expect(session().relaxedFocus).toBe('write');

    navigateActivePage('next');
    expect(canvas().activePageId).toBe(c1);
    expect(session().relaxedFocus).toBe('diagram');

    navigateActivePage('next');
    expect(canvas().activePageId).toBe(c2);
  });

  it('walks back from the first diagram to the last writing page', () => {
    session().setRelaxedFocus('diagram');
    navigateActivePage('prev');
    expect(prose().activePageId).toBe('p2');
    expect(session().relaxedFocus).toBe('write');
  });

  it('stops at both ends', () => {
    navigateActivePage('prev');
    expect(prose().activePageId).toBe('p1');
    session().setRelaxedFocus('diagram');
    canvas().setActivePage(c2);
    navigateActivePage('next');
    expect(canvas().activePageId).toBe(c2);
  });

  it('steps from the view last worked in where both show', () => {
    session().setRelaxedFocus('split');
    session().setLastSurface('canvas');
    canvas().setActivePage(c1);
    navigateActivePage('next');
    expect(canvas().activePageId).toBe(c2);
    expect(prose().activePageId).toBe('p1');
  });

  it("steps over a page waiting out a delete's Undo (DSK-260)", () => {
    usePendingPageDeletes.setState({ pending: { p2: { kind: 'prose', toastId: 't', wasActive: false } } });
    navigateActivePage('next');
    expect(canvas().activePageId).toBe(c1);
  });

  it('leaves full screen for a diagram, which full screen would cover', () => {
    session().setEditorFullscreen(true);
    prose().setActivePage('p2');
    navigateActivePage('next');
    expect(canvas().activePageId).toBe(c1);
    expect(session().editorFullscreen).toBe(false);
  });
});

describe('the page keys', () => {
  const keysOf = (id: string) => getAllCommands().find((c) => c.id === id)?.keys;

  it('add Alt+PgDn and Alt+PgUp, which browsers leave alone, and F2', () => {
    expect(keysOf('page.next')).toContain('Alt+PageDown');
    expect(keysOf('page.prev')).toContain('Alt+PageUp');
    expect(keysOf('page.rename')).toBe('F2');
    expect(findShortcutConflicts()).toEqual([]);
  });

  it("F2 renames the current page, but not a mirrored one, and not in a text field", () => {
    expect(canRenameCurrentPage()).toBe(true);
    prose().setPageMirror('p1', { provider: 'notion', externalId: 'x', syncedAt: 1 });
    expect(canRenameCurrentPage()).toBe(false);

    session().setRelaxedFocus('diagram');
    expect(canRenameCurrentPage()).toBe(true);
    const field = document.createElement('input');
    document.body.appendChild(field);
    field.focus();
    expect(canRenameCurrentPage()).toBe(false);
    field.remove();

    // Editable text on the canvas (a sticky note) keeps its F2; the writing doesn't.
    const note = document.createElement('div');
    note.setAttribute('contenteditable', 'true');
    note.tabIndex = 0;
    document.body.appendChild(note);
    note.focus();
    expect(canRenameCurrentPage()).toBe(false);
    note.remove();
    const writing = document.createElement('div');
    writing.className = 'ProseMirror';
    writing.setAttribute('contenteditable', 'true');
    writing.tabIndex = 0;
    document.body.appendChild(writing);
    writing.focus();
    expect(canRenameCurrentPage()).toBe(true);
    writing.remove();
  });
});
