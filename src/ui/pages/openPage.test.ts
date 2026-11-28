/**
 * The page decides the view (DSK-261): in Relaxed, a diagram opens in the
 * canvas and a writing page in the text; Split stays where it shows both.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openPage } from './openPage';
import { usePageStore } from '../../store/pageStore';
import { useRichTextPagesStore } from '../../store/richTextPagesStore';
import { useSessionStore } from '../../store/sessionStore';
import { useUIPreferencesStore } from '../../store/uiPreferencesStore';

const setWindow = (width: number, height: number) => {
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: height, configurable: true });
};

let diagram = '';

beforeEach(() => {
  setWindow(1280, 800);
  useUIPreferencesStore.getState().setDefaultLayout('relaxed');
  useRichTextPagesStore.setState({ pages: {}, pageOrder: [], activePageId: null });
  useRichTextPagesStore.getState().createPage('Prose', undefined, 'w1');
  useRichTextPagesStore.getState().createPage('Prose p.2', undefined, 'w2');
  usePageStore.getState().reset();
  diagram = usePageStore.getState().createPage('Canvas');
});

afterEach(() => setWindow(1024, 768));

const focus = () => useSessionStore.getState().relaxedFocus;

describe('openPage', () => {
  it('opens a diagram in the canvas, and a writing page in the text', () => {
    useSessionStore.getState().setRelaxedFocus('write');
    openPage('canvas', diagram);
    expect(usePageStore.getState().activePageId).toBe(diagram);
    expect(focus()).toBe('diagram');

    openPage('prose', 'w2');
    expect(useRichTextPagesStore.getState().activePageId).toBe('w2');
    expect(focus()).toBe('write');
  });

  it('leaves Split alone where it shows both', () => {
    useSessionStore.getState().setRelaxedFocus('split');
    openPage('canvas', diagram);
    openPage('prose', 'w2');
    expect(focus()).toBe('split');
  });

  it('shows the canvas from Split where the panes are narrow: a phone, either way up', () => {
    setWindow(375, 812);
    useSessionStore.getState().setRelaxedFocus('split');
    openPage('canvas', diagram);
    expect(focus()).toBe('diagram');

    setWindow(844, 390);
    useSessionStore.getState().setRelaxedFocus('split');
    openPage('canvas', diagram);
    expect(focus()).toBe('diagram');
  });

  it('keeps the view in the other layouts', () => {
    useUIPreferencesStore.getState().setDefaultLayout('power');
    useSessionStore.getState().setRelaxedFocus('write');
    openPage('canvas', diagram);
    expect(usePageStore.getState().activePageId).toBe(diagram);
    expect(focus()).toBe('write');
    useUIPreferencesStore.getState().setDefaultLayout('relaxed');
  });
});
