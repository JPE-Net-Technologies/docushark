/**
 * An ERD entity's Table Style colours (founder's decision, 2026-12-02). Unset,
 * the row separators are drawn in the outline's colour and the alternate rows
 * take the Row Background, yet both controls read "none", and their "No fill"
 * choice brought back the default rather than nothing. They now show the
 * colour drawn and name that choice "Default". Row Background, which really is
 * none while unset, keeps "No fill". Real panel and stores.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Vec2 } from '../math/Vec2';
import { shapeRegistry } from '../shapes/ShapeRegistry';
import { createLibraryShapeHandler } from '../shapes/library/LibraryShapeHandler';
import { erdEntityShape } from '../shapes/library/erdShapes';
import { PropertyPanel } from './PropertyPanel';
import { useDocumentStore } from '../store/documentStore';
import { useHistoryStore } from '../store/historyStore';
import { usePageStore } from '../store/pageStore';
import { useSessionStore } from '../store/sessionStore';
import type { LibraryShape, Shape } from '../shapes/Shape';

function showEntity(extra: { stroke?: string; customProperties?: Record<string, unknown> } = {}) {
  if (!shapeRegistry.hasHandler(erdEntityShape.type)) {
    shapeRegistry.register(erdEntityShape.type, createLibraryShapeHandler(erdEntityShape), erdEntityShape.metadata);
  }
  const made = shapeRegistry.getHandler(erdEntityShape.type).create(new Vec2(0, 0), 'e') as LibraryShape;
  useDocumentStore.getState().addShape({ ...made, ...extra } as Shape);
  act(() => useSessionStore.getState().select(['e']));
  render(<PropertyPanel />);
  const header = screen.getByRole('button', { name: /Table Style/ });
  if (header.getAttribute('aria-expanded') !== 'true') fireEvent.click(header);
}

/**
 * The colour control labelled `label`: its swatch, its readout, and the colour
 * the swatch shows (null for the no-colour pattern).
 */
function control(label: string) {
  const swatch = screen.getByRole('button', { name: `Open ${label.toLowerCase()} picker`, hidden: true });
  const reads = swatch.parentElement!.querySelector('.compact-color-hex-input')!.textContent;
  const patterned = swatch.querySelector('.compact-color-swatch-none') !== null;
  return { swatch, reads, colour: patterned ? null : (swatch as HTMLElement).style.backgroundColor };
}

/** A choice in the open picker. */
const choice = (name: string) =>
  within(document.querySelector('.compact-color-palette-portal') as HTMLElement).queryByRole('button', { name });

const props = () => (useDocumentStore.getState().shapes['e'] as LibraryShape).customProperties as Record<string, unknown>;

beforeEach(() => {
  usePageStore.getState().reset();
  useDocumentStore.getState().clear();
  useHistoryStore.setState({ pageHistory: {}, activePageId: null, isTracking: true });
  const page = usePageStore.getState().createPage('Page');
  usePageStore.getState().setActivePage(page);
  useHistoryStore.getState().setActivePage(page);
});

afterEach(() => {
  cleanup();
  act(() => useSessionStore.getState().clearSelection());
});

describe('Separator Color', () => {
  it('unset, reads Default with the outline colour it is drawn in', () => {
    showEntity({ stroke: '#334155' });
    const c = control('Separator Color');
    expect(c.reads).toBe('Default');
    expect(c.colour).toBe('rgb(51, 65, 85)');
  });

  it('offers Default, already chosen, and no "No fill"', () => {
    showEntity({ stroke: '#334155' });
    fireEvent.click(control('Separator Color').swatch);
    expect(choice('Default')?.getAttribute('aria-pressed')).toBe('true');
    expect(choice('No fill')).toBeNull();
  });

  it('goes back to the default after a colour was picked', () => {
    showEntity({ stroke: '#334155', customProperties: { rowSeparatorColor: '#ff0000' } });
    expect(control('Separator Color').reads).toBe('#ff0000');
    fireEvent.click(control('Separator Color').swatch);
    fireEvent.click(choice('Default')!);
    expect(props()['rowSeparatorColor']).toBe('');
    expect(control('Separator Color').reads).toBe('Default');
  });

  it('with an automatic outline, reads Default without guessing a colour', () => {
    showEntity({ stroke: 'auto' });
    const c = control('Separator Color');
    expect(c.reads).toBe('Default');
    expect(c.colour).toBeNull();
  });
});

describe('Alternate Row', () => {
  it('unset, reads Default with the Row Background it takes', () => {
    showEntity({ customProperties: { rowBackgroundColor: '#eeeeee' } });
    const c = control('Alternate Row');
    expect(c.reads).toBe('Default');
    expect(c.colour).toBe('rgb(238, 238, 238)');
  });

  it('unset with no Row Background either, reads Default with no colour', () => {
    showEntity();
    const c = control('Alternate Row');
    expect([c.reads, c.colour]).toEqual(['Default', null]);
  });
});

describe('Row Background', () => {
  it('unset really is none: keeps "No fill"', () => {
    showEntity();
    expect(control('Row Background').reads).toBe('none');
    fireEvent.click(control('Row Background').swatch);
    expect(choice('No fill')?.getAttribute('aria-pressed')).toBe('true');
  });
});
