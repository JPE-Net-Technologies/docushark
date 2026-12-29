/**
 * The Documents header's three shapes (DSK-196, DSK-206): one wide row on a
 * computer, two rows on a phone, and one row on a phone held sideways, where
 * two rows cost a third of a 375px-tall screen.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useConnectionStore } from '../../store/connectionStore';
import { DocumentsHome } from './DocumentsHome';
import { DOCUMENTS_COMPACT_QUERY, SHORT_HEIGHT_QUERY } from '../layout/useMediaQuery';

/** A screen on which exactly the given media queries match. */
function screenMatching(...queries: string[]) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: queries.includes(query),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));
}

function header() {
  render(<DocumentsHome onLeaveToEditor={() => {}} />);
  return document.querySelector('.documents-home header.dh-top') as HTMLElement;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('the Documents header', () => {
  it('is one row on a phone held sideways: title, search, View and New', () => {
    screenMatching(DOCUMENTS_COMPACT_QUERY, SHORT_HEIGHT_QUERY);
    const top = header();
    expect(top.classList.contains('dh-top--one-row')).toBe(true);
    const rows = top.querySelectorAll('.dh-top-row');
    expect(rows).toHaveLength(1);
    const row = within(rows[0] as HTMLElement);
    expect(row.getByRole('textbox', { name: /^Search/ })).toBeTruthy();
    expect(row.getByRole('button', { name: /^View/ })).toBeTruthy();
    expect(row.getByRole('button', { name: /New/ })).toBeTruthy();
  });

  it('is two rows on a phone held upright', () => {
    screenMatching(DOCUMENTS_COMPACT_QUERY);
    const top = header();
    expect(top.classList.contains('dh-top--narrow')).toBe(true);
    expect(top.classList.contains('dh-top--one-row')).toBe(false);
    expect(top.querySelectorAll('.dh-top-row')).toHaveLength(2);
  });

  it('is the wide header on a computer, even a short window', () => {
    screenMatching(SHORT_HEIGHT_QUERY);
    const top = header();
    expect(top.classList.contains('dh-top--narrow')).toBe(false);
    expect(top.querySelectorAll('.dh-top-row')).toHaveLength(0);
  });
});

describe('the New menu, when nothing can be made in the workspace', () => {
  afterEach(() => useConnectionStore.setState({ workspaceFull: null }));

  it.each([
    [null, 'New workspace document (sign in or go online)'],
    ['connections' as const, 'New workspace document (your workspace is full)'],
  ])('says why (full: %s)', (workspaceFull, label) => {
    useConnectionStore.setState({ workspaceFull });
    screenMatching();
    fireEvent.click(within(header()).getByRole('button', { name: 'Choose where to create the document' }));
    const item = screen.getByRole('menuitem', { name: label });
    expect(item.getAttribute('aria-disabled') ?? String((item as HTMLButtonElement).disabled)).toBe('true');
  });
});
