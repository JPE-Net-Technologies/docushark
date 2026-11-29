/**
 * The command palette finds pages and documents as well as commands
 * (DSK-263): each from a result source, shown once you type, the better match
 * first.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('../services/openDocument', () => ({ openDocumentById: vi.fn(async () => {}) }));

import { CommandPalette } from './CommandPalette';
import { openDocumentById } from '../services/openDocument';
import { registerResultSource } from './palette/resultSources';
import { useRichTextPagesStore } from '../store/richTextPagesStore';
import { usePageStore } from '../store/pageStore';
import { useDocumentStore } from '../store/documentStore';
import { useDocumentRegistry } from '../store/documentRegistry';
import { useSessionStore } from '../store/sessionStore';
import { useUIPreferencesStore } from '../store/uiPreferencesStore';
import type { DocumentRegistryEntry } from '../types/DocumentRegistry';

const sections = () => Array.from(document.querySelectorAll('.command-palette-section')).map((s) => s.textContent);
const labels = () => Array.from(document.querySelectorAll('.command-palette-item-label')).map((s) => s.textContent);
const type = (text: string) =>
  fireEvent.change(screen.getByPlaceholderText('Search commands, pages and documents…'), { target: { value: text } });

let zebra = '';

beforeEach(() => {
  // jsdom doesn't lay out, so it has no scrollIntoView.
  Element.prototype.scrollIntoView = vi.fn();
  // run() defers to the next frame, so the palette closes first.
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
    cb(0);
    return 0;
  });
  useUIPreferencesStore.getState().setDefaultLayout('relaxed');
  useSessionStore.getState().setRelaxedFocus('write');
  useRichTextPagesStore.setState({ pages: {}, pageOrder: [], activePageId: null });
  useRichTextPagesStore.getState().createPage('Prose', undefined, 'p1');
  useRichTextPagesStore.getState().createPage('Zebra notes', undefined, 'p2');
  useRichTextPagesStore.getState().setActivePage('p1');
  usePageStore.getState().reset();
  useDocumentStore.getState().clear();
  usePageStore.getState().createPage('Canvas');
  zebra = usePageStore.getState().createPage('Zebra flow');
  useDocumentRegistry.setState({
    activeDocumentId: 'doc-open',
    entries: {
      'doc-open': { record: { id: 'doc-open', name: 'Zebra open', type: 'local' }, isLoading: false } as unknown as DocumentRegistryEntry,
      'doc-2': { record: { id: 'doc-2', name: 'Zebra archive', type: 'local' }, isLoading: false } as unknown as DocumentRegistryEntry,
    },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('the command palette', () => {
  it('shows recent commands alone until you type', () => {
    render(<CommandPalette isOpen onClose={() => {}} />);
    expect(labels()).not.toContain('Zebra notes');
    expect(sections()).toEqual(['Commands']);
  });

  it('finds the open document’s pages, writing and diagrams, then other documents', () => {
    render(<CommandPalette isOpen onClose={() => {}} />);
    type('zebra');
    expect(sections()).toEqual(['Pages', 'Documents']);
    expect(labels()).toEqual(['Zebra notes', 'Zebra flow', 'Zebra archive']);
  });

  it('opens a page in the view it needs', () => {
    const onClose = vi.fn();
    render(<CommandPalette isOpen onClose={onClose} />);
    type('zebra flow');
    fireEvent.keyDown(screen.getByPlaceholderText('Search commands, pages and documents…'), { key: 'Enter' });
    expect(onClose).toHaveBeenCalled();
    expect(usePageStore.getState().activePageId).toBe(zebra);
    expect(useSessionStore.getState().relaxedFocus).toBe('diagram');
  });

  it('opens a document from its result', () => {
    render(<CommandPalette isOpen onClose={() => {}} />);
    type('zebra arch');
    fireEvent.click(screen.getByText('Zebra archive'));
    expect(openDocumentById).toHaveBeenCalledWith('doc-2');
  });

  it('puts a run whose name contains the query before one that only spells it', () => {
    const remove = registerResultSource({
      id: 'test-letters',
      section: 'Letters',
      rank: 1,
      limit: 5,
      search: () => [{ id: 'x', label: 'Zone of every bright apple', icon: null, strength: 1, score: 50, run: () => {} }],
    });
    act(() => {
      render(<CommandPalette isOpen onClose={() => {}} />);
    });
    type('zebra');
    // "Letters" ranks before Pages, but its only match spells z-e-b-r-a.
    expect(sections()).toEqual(['Pages', 'Documents', 'Letters']);
    remove();
  });
});
