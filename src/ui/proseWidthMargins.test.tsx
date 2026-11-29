/**
 * The writing column's width and margins (DSK-90): a Narrow width beside
 * Normal and Wide, and Margins (Compact, Normal, Roomy) for the space beside
 * the text. jsdom can't lay anything out, so the stylesheet contract is
 * pinned here; the layout itself was checked in a browser.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { LayoutSettings } from './settings/LayoutSettings';
import { useUIPreferencesStore } from '../store/uiPreferencesStore';
import { PROSE_MARGINS, READING_WIDTHS } from './layout/types';

const css = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8');

/** The declarations of the first `selector {…}` block in `source`. */
function rule(source: string, selector: string): string {
  const start = source.indexOf(`${selector} {`);
  expect(start, `no ${selector} rule`).toBeGreaterThanOrEqual(0);
  return source.slice(start, source.indexOf('}', start) + 1);
}

beforeEach(() => {
  localStorage.clear();
  useUIPreferencesStore.getState().reset();
});

describe('reading width and margins: the stylesheets', () => {
  const panel = css('src/ui/DocumentEditorPanel.css');
  const editor = css('src/ui/TiptapEditor.css');
  const paper = css('src/paper/paper-mode.css');

  it('gives Narrow a shorter measure than Normal', () => {
    expect(rule(panel, ".document-editor-panel[data-reading-width='narrow']")).toMatch(/--reading-measure:\s*44rem/);
    expect(panel).toMatch(/\.document-editor-panel \{\s*--reading-measure:\s*52rem/);
  });

  it('sets the space beside the text from the Margins choice', () => {
    expect(rule(panel, ".document-editor-panel[data-prose-margins='compact']")).toMatch(/--prose-margin:\s*0\.5rem/);
    expect(rule(panel, ".document-editor-panel[data-prose-margins='roomy']")).toMatch(/--prose-margin:\s*2\.5rem/);
    // Normal is the editor's long-standing 1rem.
    expect(rule(editor, '.tiptap-editor .ProseMirror')).toMatch(/padding:\s*1rem var\(--prose-margin, 1rem\)/);
  });

  it("leaves Paper Mode's page margins alone", () => {
    expect(rule(paper, '.paper-mode .tiptap-editor .ProseMirror')).toMatch(/padding:\s*var\(--paper-margin-top\)/);
  });
});

describe('reading width and margins: Settings → Layout', () => {
  it('offers Narrow, Normal and Wide, and Compact, Normal and Roomy', () => {
    expect(READING_WIDTHS).toEqual(['narrow', 'normal', 'wide']);
    expect(PROSE_MARGINS).toEqual(['compact', 'normal', 'roomy']);
    render(<LayoutSettings />);
    for (const label of ['Narrow', 'Compact', 'Roomy']) expect(screen.getByText(label)).toBeTruthy();
  });

  it('stores the choices', () => {
    render(<LayoutSettings />);
    fireEvent.click(screen.getByRole('radio', { name: /^Narrow/ }));
    fireEvent.click(screen.getByRole('radio', { name: /^Roomy/ }));
    const { layout } = useUIPreferencesStore.getState();
    expect(layout.readingWidth).toBe('narrow');
    expect(layout.proseMargins).toBe('roomy');
  });

  it('shows Normal margins for state saved before Margins existed', () => {
    useUIPreferencesStore.setState((s) => {
      const { proseMargins: _dropped, ...layout } = s.layout;
      return { layout };
    });
    render(<LayoutSettings />);
    expect((screen.getByRole('radio', { name: /^Normal.*A little space/ }) as HTMLInputElement).checked).toBe(true);
  });
});
