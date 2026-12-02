/**
 * The Properties panel's resize handle (DSK-294) is the shared edge handle:
 * focusable, and the arrow keys resize the panel as they do a docked panel's.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { PropertyPanel } from './PropertyPanel';
import { RESIZE_KEY_STEP } from './layout/EdgeResizeHandle';

afterEach(cleanup);

const handle = () => screen.getByRole('separator', { name: 'Resize the Properties panel' });
const width = (container: HTMLElement) => parseInt((container.querySelector('.property-panel') as HTMLElement).style.width, 10);

describe('the Properties panel’s resize handle', () => {
  it('can be focused, and the arrow keys resize the panel docked right', () => {
    const { container } = render(<PropertyPanel />);
    expect(handle().tabIndex).toBe(0);
    const before = width(container);
    // Docked right, the handle is on the left edge: ArrowLeft grows the panel.
    fireEvent.keyDown(handle(), { key: 'ArrowLeft' });
    expect(width(container)).toBe(before + RESIZE_KEY_STEP);
    fireEvent.keyDown(handle(), { key: 'ArrowRight' });
    expect(width(container)).toBe(before);
  });

  it('takes the right edge when docked left', () => {
    const { container } = render(<PropertyPanel className="property-panel-left-dock" />);
    expect(handle().classList.contains('edge-handle--right')).toBe(true);
    const before = width(container);
    fireEvent.keyDown(handle(), { key: 'ArrowRight' });
    expect(width(container)).toBe(before + RESIZE_KEY_STEP);
  });

  it('isn’t clipped by the panel, so its target reaches past the edge', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/ui/PropertyPanel.css'), 'utf8');
    const panelRule = css.match(/\n\.property-panel \{([^}]*)\}/)?.[1] ?? '';
    expect(panelRule).toMatch(/overflow:\s*visible/);
    // The content still clips and scrolls in its own regions.
    expect(css.match(/\n\.property-panel-tabpanel \{([^}]*)\}/)?.[1]).toMatch(/overflow:\s*hidden/);
    expect(css.match(/\n\.property-panel-content \{([^}]*)\}/)?.[1]).toMatch(/overflow-y:\s*auto/);
  });
});
