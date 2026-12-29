/**
 * Which pages are on screen (DSK-263): their tabs light up, both where the
 * text and the canvas show; the current page is on the view last worked in.
 */
import { describe, expect, it } from 'vitest';
import { litPages, viewsShown, type ScreenInputs } from './pagesOnScreen';

const base: ScreenInputs = {
  mode: 'relaxed',
  focus: 'write',
  band: 'wide',
  documentVisible: true,
  fullscreen: false,
  covered: false,
  last: null,
};
const at = (inputs: Partial<ScreenInputs>) => litPages({ ...base, ...inputs }, 'w1', 'd1');

describe('litPages', () => {
  it('lights the writing page in Relaxed Write, and the diagram in Canvas', () => {
    expect(at({})).toEqual({ prose: 'w1', canvas: null, current: { kind: 'prose', id: 'w1' } });
    expect(at({ focus: 'diagram' })).toEqual({ prose: null, canvas: 'd1', current: { kind: 'canvas', id: 'd1' } });
  });

  it('lights both in Split, with the current page on the view last worked in', () => {
    expect(at({ focus: 'split' })).toMatchObject({ prose: 'w1', canvas: 'd1', current: { kind: 'prose' } });
    expect(at({ focus: 'split', last: 'canvas' }).current).toEqual({ kind: 'canvas', id: 'd1' });
  });

  it('shows Split as the text alone where the panes are laid out narrow', () => {
    expect(at({ focus: 'split', band: 'narrow' })).toMatchObject({ prose: 'w1', canvas: null });
  });

  it('lights both in the docked layouts, and the diagram alone while the document panel is hidden', () => {
    expect(at({ mode: 'power', last: 'canvas' })).toMatchObject({ prose: 'w1', canvas: 'd1', current: { kind: 'canvas' } });
    expect(at({ mode: 'designer', documentVisible: false })).toMatchObject({ prose: null, canvas: 'd1' });
  });

  it('shows the text alone in full screen, whichever view was last worked in', () => {
    expect(viewsShown({ ...base, mode: 'technician', fullscreen: true })).toEqual({ prose: true, canvas: false });
    expect(at({ mode: 'technician', fullscreen: true, last: 'canvas' })).toEqual({
      prose: 'w1',
      canvas: null,
      current: { kind: 'prose', id: 'w1' },
    });
  });

  it('shows no diagram while a docked file is in the canvas’s place', () => {
    expect(viewsShown({ ...base, focus: 'split', covered: true })).toEqual({ prose: true, canvas: false });
    expect(at({ mode: 'technician', covered: true, last: 'canvas' })).toMatchObject({ canvas: null, current: { kind: 'prose' } });
  });

  it("falls back to the other kind's page when a kind has none open", () => {
    expect(litPages({ ...base, focus: 'diagram' }, 'w1', null).current).toEqual({ kind: 'prose', id: 'w1' });
    expect(litPages(base, null, null).current).toBeNull();
  });
});
