/**
 * The writing panel carries the reading width and the Margins choice (DSK-90)
 * as data attributes, which DocumentEditorPanel.css turns into the column's
 * measure and the space beside the text.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';

vi.mock('./layout/useMobileAdaptation', () => ({ useMobileAdaptation: () => ({ mobileActive: false }) }));
vi.mock('./TiptapEditor', () => ({ TiptapEditor: () => null }));
vi.mock('./CollaborativeProseEditor', () => ({ CollaborativeProseEditor: () => null }));
vi.mock('./DocumentEditorToolbar', () => ({ DocumentEditorToolbar: () => null }));
vi.mock('./mobile/MobileProseToolbar', () => ({ MobileProseToolbar: () => null }));
vi.mock('./ProseSelectionBubble', () => ({ ProseSelectionBubble: () => null }));

import { DocumentEditorPanel } from './DocumentEditorPanel';
import { useUIPreferencesStore } from '../store/uiPreferencesStore';

beforeEach(() => {
  localStorage.clear();
  useUIPreferencesStore.getState().reset();
});

afterEach(cleanup);

describe('the writing panel', () => {
  it('carries the reading width and the margins', () => {
    const { container } = render(<DocumentEditorPanel />);
    const panel = () => container.querySelector('.document-editor-panel') as HTMLElement;
    expect(panel().dataset['proseMargins']).toBe('normal');
    act(() => {
      useUIPreferencesStore.getState().setReadingWidth('narrow');
      useUIPreferencesStore.getState().setProseMargins('roomy');
    });
    expect(panel().dataset['readingWidth']).toBe('narrow');
    expect(panel().dataset['proseMargins']).toBe('roomy');
  });
});
