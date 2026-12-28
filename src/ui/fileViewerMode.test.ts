/** How an open file shows, and where its pane goes, for every kind of window. */
import { describe, expect, it } from 'vitest';
import { filePanePlacement, resolveViewerMode, type FileViewInputs, type FileViewerMode } from './fileViewerMode';

/** A wide window in Relaxed's Write focus: the writing alone, and a file opened from it. */
const base: FileViewInputs = {
  requested: 'docked',
  from: 'prose',
  mode: 'relaxed',
  focus: 'write',
  band: 'wide',
  documentVisible: true,
  fullscreen: false,
  mobileActive: false,
  roomForThree: false,
};
const ways: FileViewerMode[] = ['docked', 'floating', 'modal'];
const shows = (inputs: Partial<FileViewInputs>) => ways.map((requested) => resolveViewerMode({ ...base, ...inputs, requested }));
const placed = (inputs: Partial<FileViewInputs>) => filePanePlacement({ ...base, ...inputs });

describe('how a file shows', () => {
  it.each<[string, Partial<FileViewInputs>, FileViewerMode[]]>([
    ['as chosen, where there is room', {}, ['docked', 'floating', 'modal']],
    ['on the full screen on a phone, whatever was chosen', { mobileActive: true }, ['modal', 'modal', 'modal']],
    ['docked only where two panes fit', { band: 'narrow' }, ['modal', 'floating', 'modal']],
    ['docked only beside something: not in the writing’s full screen', { fullscreen: true }, ['modal', 'floating', 'modal']],
  ])('%s', (_case, inputs, expected) => {
    expect(shows(inputs)).toEqual(expected);
  });
});

describe('where its pane goes', () => {
  it('beside the one surface on screen', () => {
    expect(placed({ focus: 'write' })).toBe('beside');
    expect(placed({ focus: 'diagram', from: 'canvas' })).toBe('beside');
    expect(placed({ mode: 'technician', documentVisible: false, from: 'canvas' })).toBe('beside');
  });

  it('in the canvas’s place when the writing it was opened from is beside it, however wide the window', () => {
    for (const roomForThree of [false, true]) {
      expect(placed({ focus: 'split', roomForThree })).toBe('instead-of-canvas');
      expect(placed({ mode: 'technician', roomForThree })).toBe('instead-of-canvas');
    }
  });

  it('beside the canvas it was opened from when all three fit, and else in its place', () => {
    expect(placed({ focus: 'split', from: 'canvas', roomForThree: true })).toBe('beside');
    expect(placed({ focus: 'split', from: 'canvas' })).toBe('instead-of-canvas');
  });

  it('nowhere when it isn’t docked', () => {
    expect(placed({ requested: 'floating' })).toBeNull();
    expect(placed({ requested: 'modal' })).toBeNull();
    expect(placed({ band: 'narrow' })).toBeNull();
    expect(placed({ mobileActive: true })).toBeNull();
  });
});
