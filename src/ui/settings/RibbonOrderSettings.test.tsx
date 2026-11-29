/**
 * A custom order for the writing ribbon's Home groups (DSK-255): set in
 * Settings → Layout, followed by the ribbon, and reset to the default.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { useUIPreferencesStore } from '../../store/uiPreferencesStore';
import { HOME_GROUP_ORDER } from '../formatCatalogue';
import { extensions } from '../TiptapEditor';
import { TiptapEditorProvider } from '../TiptapEditorContext';
import { DocumentEditorToolbar } from '../DocumentEditorToolbar';
import { RibbonOrderSettings } from './RibbonOrderSettings';

beforeEach(() => {
  useUIPreferencesStore.setState({ ribbonHomeOrder: null });
});

afterEach(() => {
  cleanup();
  useUIPreferencesStore.setState({ ribbonHomeOrder: null });
});

const stored = () => useUIPreferencesStore.getState().ribbonHomeOrder;

describe('the writing ribbon order (DSK-255)', () => {
  it('moves a group with the arrow keys on its handle, and stores the new order', () => {
    render(<RibbonOrderSettings />);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Move Document settings (Aa)' }), { key: 'ArrowUp' });
    expect(stored()).toEqual(['style', 'inline', 'blocks', 'link', 'colour', 'script', 'document', 'align']);
  });

  it('stores no order once the groups are back in the default one', () => {
    useUIPreferencesStore.setState({ ribbonHomeOrder: ['style', 'inline', 'blocks', 'link', 'colour', 'script', 'document', 'align'] });
    render(<RibbonOrderSettings />);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Move Document settings (Aa)' }), { key: 'ArrowDown' });
    expect(stored()).toBeNull();
  });

  it('resets to the default, and offers Reset only when there is something to reset', () => {
    render(<RibbonOrderSettings />);
    const reset = screen.getByRole('button', { name: 'Reset to the default order' }) as HTMLButtonElement;
    expect(reset.disabled).toBe(true);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Move Alignment' }), { key: 'ArrowUp' });
    expect(reset.disabled).toBe(false);
    fireEvent.click(reset);
    expect(stored()).toBeNull();
  });

  it('is the order the ribbon shows Home in', () => {
    useUIPreferencesStore.setState({ ribbonHomeOrder: ['align', 'style', 'inline', 'blocks', 'link', 'colour', 'script', 'document'] });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const editor = new Editor({ element: host, extensions, content: '<p>x</p>' });
    try {
      const { container } = render(
        <TiptapEditorProvider value={editor}>
          <DocumentEditorToolbar />
        </TiptapEditorProvider>,
      );
      const groups = [...container.querySelectorAll('.ribbon-panel-content [data-group]')].map((g) => g.getAttribute('data-group'));
      expect(groups).toEqual(['align', 'style', 'inline', 'blocks', 'link', 'colour', 'script', 'document']);
      // Each group carries its own fold priority, wherever it sits.
      expect(container.querySelector('[data-group="align"]')!.getAttribute('data-fold-priority')).toBe('20');
    } finally {
      editor.destroy();
      host.remove();
    }
  });

  it('shows Home in the default order when nothing is stored', () => {
    expect(stored()).toBeNull();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const editor = new Editor({ element: host, extensions, content: '<p>x</p>' });
    try {
      const { container } = render(
        <TiptapEditorProvider value={editor}>
          <DocumentEditorToolbar />
        </TiptapEditorProvider>,
      );
      const groups = [...container.querySelectorAll('.ribbon-panel-content [data-group]')].map((g) => g.getAttribute('data-group'));
      expect(groups).toEqual([...HOME_GROUP_ORDER]);
    } finally {
      editor.destroy();
      host.remove();
    }
  });
});
