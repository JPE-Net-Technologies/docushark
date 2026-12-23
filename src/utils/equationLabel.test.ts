/** The pictures labels are drawn with: one each, bounded, and waited for by exports. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EquationPicture, SetEquation } from './equationPicture';

const setEquation = vi.fn<(latex: string, display: boolean) => Promise<SetEquation | null>>();
const equationPicture = vi.fn<(set: SetEquation, color: string) => Promise<EquationPicture>>();
vi.mock('./equationPicture', () => ({ setEquation, equationPicture }));

const picture = (latex: string, color: string) => ({ latex, color }) as unknown as EquationPicture;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

let labels: typeof import('./equationLabel');

beforeEach(async () => {
  vi.resetModules();
  setEquation.mockReset().mockImplementation(async (latex) => ({ html: latex }) as unknown as SetEquation);
  equationPicture.mockReset().mockImplementation(async (set, color) => picture(set.html, color));
  labels = await import('./equationLabel');
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a label’s picture', () => {
  it('is made once per equation and colour, however often it’s drawn, and says when it’s ready', async () => {
    const ready = vi.fn();
    const unsubscribe = labels.onEquationReady(ready);
    for (let frame = 0; frame < 5; frame++) expect(labels.labelEquation('x', '#000').state).toBe('loading');
    await settle();
    expect(ready).toHaveBeenCalledTimes(1);
    for (let frame = 0; frame < 5; frame++) expect(labels.labelEquation('x', '#000').picture).toEqual(picture('x', '#000'));
    labels.labelEquation('x', '#fff');
    await settle();
    expect(equationPicture.mock.calls.map(([, color]) => color)).toEqual(['#000', '#fff']);
    unsubscribe();
    labels.labelEquation('y', '#000');
    await settle();
    expect(ready, 'no one is told after leaving').toHaveBeenCalledTimes(2);
  });

  it('shows the last colour until a new one’s is ready, not the source', async () => {
    labels.labelEquation('x', '#000');
    await settle();
    expect(labels.labelEquation('x', '#fff')).toEqual({ state: 'loading', picture: picture('x', '#000') });
    await settle();
    expect(labels.labelEquation('x', '#fff').picture).toEqual(picture('x', '#fff'));
  });

  it('says when KaTeX can’t read it', async () => {
    setEquation.mockResolvedValue(null);
    labels.labelEquation('\\frac{', '#000');
    await settle();
    expect(labels.labelEquation('\\frac{', '#000')).toMatchObject({ state: 'unreadable', picture: null });
  });

  it('isn’t asked for again on every frame after a failed load, only after a while', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ready = vi.fn();
    labels.onEquationReady(ready);
    setEquation.mockRejectedValueOnce(new Error('offline'));
    labels.labelEquation('x', '#000');
    await vi.advanceTimersByTimeAsync(0);
    for (let frame = 0; frame < 5; frame++) expect(labels.labelEquation('x', '#000').state).toBe('failed');
    await vi.advanceTimersByTimeAsync(29_000);
    expect(ready, 'its source already shows').not.toHaveBeenCalled();
    expect(setEquation).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(ready, 'the canvas is drawn again, to ask again').toHaveBeenCalledTimes(1);
    expect(labels.labelEquation('x', '#000').state).toBe('loading');
    await vi.advanceTimersByTimeAsync(0);
    expect(labels.labelEquation('x', '#000').state).toBe('ready');
  });
});

describe('the bound on pictures', () => {
  const drawAll = (names: string[]) => names.map((name) => labels.labelEquation(name, '#000').state);
  const names = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `x_${from + i}`);

  it('lets go of the longest unused past a hundred', async () => {
    for (const name of names(0, 130)) {
      labels.labelEquation(name, '#000');
      await settle();
    }
    setEquation.mockClear();
    drawAll(names(30, 130));
    expect(setEquation, 'the last hundred are kept').not.toHaveBeenCalled();
    labels.labelEquation('x_0', '#000');
    expect(setEquation, 'the first ones are gone').toHaveBeenCalledTimes(1);
  });

  it('keeps every one a drawing uses, so a crowded page doesn’t ask for them for ever', async () => {
    const crowd = names(0, 150);
    drawAll(crowd);
    await settle();
    expect(setEquation).toHaveBeenCalledTimes(150);
    for (let frame = 0; frame < 3; frame++) {
      expect(new Set(drawAll(crowd))).toEqual(new Set(['ready']));
      await settle();
    }
    expect(setEquation, 'nothing was made twice').toHaveBeenCalledTimes(150);
  });
});

describe('waiting for a drawing’s equations', () => {
  it('draws again until each is ready, and says so', async () => {
    const states: string[] = [];
    const ready = await labels.whenEquationsReady(() => {
      states.push(`${labels.labelEquation('a', '#000').state} ${labels.labelEquation('b', '#000').state}`);
    });
    expect(ready).toBe(true);
    expect(states).toEqual(['loading loading', 'ready ready']);
  });

  it('draws once when there are none to wait for', async () => {
    const draw = vi.fn();
    expect(await labels.whenEquationsReady(draw)).toBe(true);
    expect(draw).toHaveBeenCalledTimes(1);
  });

  it('stops at its limit, and says one is missing', async () => {
    vi.useFakeTimers();
    setEquation.mockImplementation(() => new Promise(() => {}));
    const result = labels.whenEquationsReady(() => labels.labelEquation('a', '#000'), 5000);
    await vi.advanceTimersByTimeAsync(4999);
    let done = false;
    void result.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBe(false);
  });

  it('counts an unreadable one as ready, and a failed one as missing', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    setEquation.mockResolvedValueOnce(null);
    expect(await labels.whenEquationsReady(() => labels.labelEquation('bad', '#000'))).toBe(true);
    setEquation.mockRejectedValueOnce(new Error('offline'));
    expect(await labels.whenEquationsReady(() => labels.labelEquation('gone', '#000'))).toBe(false);
    expect(await labels.whenEquationsReady(() => labels.labelEquation('gone', '#000')), 'the next export tries again').toBe(true);
  });

  it('keeps an export’s equations while the canvas draws others', async () => {
    const crowd = Array.from({ length: 140 }, (_, i) => `x_${i}`);
    let release: () => void = () => {};
    const slow = new Promise<void>((resolve) => (release = resolve));
    setEquation.mockImplementation(async (latex) => {
      if (latex === 'x_139') await slow;
      return { html: latex } as unknown as SetEquation;
    });
    const ready = labels.whenEquationsReady(() => crowd.forEach((name) => labels.labelEquation(name, '#000')));
    await settle();
    labels.labelEquation('on the canvas', '#000');
    await settle();
    release();
    expect(await ready).toBe(true);
    expect(setEquation.mock.calls.filter(([latex]) => latex === 'x_0').length, 'none was dropped and made again').toBe(1);
  });
});
