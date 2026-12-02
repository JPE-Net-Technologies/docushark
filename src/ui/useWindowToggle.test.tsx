/**
 * The palette and the shape search open from the command registry's key
 * handler, through a window event. Opened at React's default priority they
 * rendered a task later, so a key typed straight after Ctrl+K reached the
 * canvas. They now render before the key handler returns.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { useWindowToggle } from './useWindowToggle';

function Harness() {
  const [open, setOpen] = useState(false);
  useWindowToggle('test:toggle-field', setOpen);
  return open ? <input data-testid="field" /> : null;
}

/** As the registry does: a native key handler raises the window event. */
const raiseFromKeyHandler = () => window.dispatchEvent(new CustomEvent('test:toggle-field'));

let previousActEnvironment: unknown;

beforeEach(() => {
  // Outside act(), as in the browser: nothing flushes React's queue for us.
  previousActEnvironment = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: unknown }).IS_REACT_ACT_ENVIRONMENT;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: unknown }).IS_REACT_ACT_ENVIRONMENT = false;
  window.addEventListener('keydown', raiseFromKeyHandler);
});

afterEach(() => {
  window.removeEventListener('keydown', raiseFromKeyHandler);
  cleanup();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: unknown }).IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
});

describe('opening from the key handler', () => {
  it('renders before the key handler returns, so the next key finds the field', () => {
    render(<Harness />);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true }));
    // Nothing awaited: the field must already be there.
    expect(screen.queryByTestId('field')).not.toBeNull();
  });

  it('closes the same way', () => {
    render(<Harness />);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true }));
    expect(screen.queryByTestId('field')).toBeNull();
  });
});
