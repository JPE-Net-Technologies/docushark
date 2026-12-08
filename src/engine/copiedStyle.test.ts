/** Copy style and Paste style: one shape's look, put on others. */
import { beforeEach, describe, expect, it } from 'vitest';
import '../shapes/registerBuiltInShapes';
import { DEFAULT_CONNECTOR, DEFAULT_RECTANGLE, type Shape } from '../shapes/Shape';
import { useDocumentRegistry } from '../store/documentRegistry';
import { useDocumentStore } from '../store/documentStore';
import { useHistoryStore } from '../store/historyStore';
import { useSessionStore } from '../store/sessionStore';
import { canPasteStyle, copyStyle, pasteStyle } from './copiedStyle';

const box = (id: string, extra: object = {}) =>
  ({ ...DEFAULT_RECTANGLE, id, type: 'rectangle', x: 0, y: 0, width: 100, height: 50, ...extra }) as Shape;
const LOOK = { fill: '#ff6600', stroke: '#123456', strokeWidth: 4, opacity: 0.5, cornerRadius: 12, labelColor: '#ffffff', labelFontSize: 20 };

const select = (...ids: string[]) => useSessionStore.getState().select(ids);
const shape = (id: string) => useDocumentStore.getState().shapes[id]!;

describe('copying a style', () => {
  beforeEach(() => {
    useDocumentStore.getState().clear();
    useDocumentRegistry.setState({ activeDocumentId: null });
    useDocumentStore.getState().addShapes([
      box('liked', { ...LOOK, label: 'Liked', iconId: 'builtin:star', styleProfileId: 'mine' }),
      box('plain', { label: 'Plain', width: 300, iconId: 'builtin:cloud' }),
      box('other', { styleProfileId: 'theirs' }),
      { ...DEFAULT_CONNECTOR, id: 'line', type: 'connector', x: 0, y: 0, x2: 50, y2: 50, stroke: '#00aa88', endArrow: true } as Shape,
    ]);
    useHistoryStore.setState({ pageHistory: {}, activePageId: 'page-1', isTracking: true });
  });

  it('gives every selected shape the look, and leaves its text, size and icon', () => {
    select('liked');
    copyStyle();
    select('plain', 'other');
    pasteStyle();
    expect(shape('plain')).toMatchObject({ ...LOOK, styleProfileId: 'mine', label: 'Plain', width: 300, iconId: 'builtin:cloud' });
    expect(shape('other')).toMatchObject({ ...LOOK, styleProfileId: 'mine' });
    expect(shape('liked')).toMatchObject({ label: 'Liked', iconId: 'builtin:star' });
  });

  it('is one step to undo', () => {
    select('liked');
    copyStyle();
    select('plain', 'other');
    pasteStyle();
    useHistoryStore.getState().undo();
    expect([shape('plain').fill, shape('other').fill]).toEqual([DEFAULT_RECTANGLE.fill, DEFAULT_RECTANGLE.fill]);
  });

  it('crosses to another kind of shape, where the two share a setting', () => {
    select('line');
    copyStyle();
    select('liked');
    pasteStyle();
    expect(shape('liked')).toMatchObject({ stroke: '#00aa88', cornerRadius: 12 });
    expect(shape('liked')).not.toHaveProperty('endArrow');
  });

  it("takes a shape off its style profile when the look isn't from one", () => {
    select('plain');
    copyStyle();
    select('other');
    pasteStyle();
    expect(shape('other').styleProfileId).toBeUndefined();
  });

  it('needs a selection, and a document that can be edited', () => {
    select('liked');
    copyStyle();
    select();
    expect(canPasteStyle()).toBe(false);
    select('plain');
    expect(canPasteStyle()).toBe(true);
    useDocumentRegistry.setState({ activeDocumentId: 'someone-elses', entries: {} }); // unknown means read-only
    expect(canPasteStyle()).toBe(false);
    pasteStyle();
    expect(shape('plain').fill).toBe(DEFAULT_RECTANGLE.fill);
  });
});
