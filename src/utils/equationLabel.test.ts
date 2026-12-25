/** The pictures labels are drawn with: one each, bounded, and waited for by exports. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EquationPicture, SetEquation } from './equationPicture';

const setEquation = vi.fn<(latex: string, display: boolean) => Promise<SetEquation | null>>();
const equationPicture = vi.fn<(set: SetEquation, color: string) => Promise<EquationPicture>>();
vi.mock('./equationPicture', () => ({ setEquation, equationPicture }));

const picture = (latex: string, color: string) => ({ latex, color }) as unknown as EquationPicture;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

let labels: typeof import('./equationLabel');
let images: typeof import('./drawnImages');

beforeEach(async () => {
  vi.resetModules();
  setEquation.mockReset().mockImplementation(async (latex) => ({ html: latex }) as unknown as SetEquation);
  equationPicture.mockReset().mockImplementation(async (set, color) => picture(set.html, color));
  labels = await import('./equationLabel');
  images = await import('./drawnImages');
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

describe('a page of labels', () => {
  /** Pictures that take until `finish()`, one each time. */
  const underWay = () => {
    const done: Array<() => void> = [];
    equationPicture.mockImplementation((set, color) => new Promise((resolve) => done.push(() => resolve(picture(set.html, color)))));
    return { count: () => done.length, finish: async () => { done.shift()!(); await settle(); } };
  };
  const draw = (from: number, to: number) => {
    for (let i = from; i < to; i++) labels.labelEquation(`x_{${i}}`, '#000');
  };

  it('is made eight at a time, in order, so that the app answers in between', async () => {
    const pictures = underWay();
    draw(0, 30);
    await settle();
    for (let left = 30; left > 0; left--) {
      expect(pictures.count(), `${left} left`).toBe(Math.min(8, left));
      await pictures.finish();
    }
    expect(equationPicture.mock.calls.map(([set]) => set.html)).toEqual(Array.from({ length: 30 }, (_, i) => `x_{${i}}`));
    expect(labels.labelEquation('x_{29}', '#000').state).toBe('ready');
  });

  it('goes on after some that can’t be loaded or read', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    setEquation.mockImplementation(async (latex) => {
      const i = Number(/\d+/.exec(latex));
      if (i < 9) throw new Error('offline');
      return i < 18 ? null : ({ html: latex } as unknown as SetEquation);
    });
    draw(0, 30);
    await settle();
    expect(Array.from({ length: 30 }, (_, i) => labels.labelEquation(`x_{${i}}`, '#000').state)).toEqual(
      Array.from({ length: 30 }, (_, i) => (i < 9 ? 'failed' : i < 18 ? 'unreadable' : 'ready')),
    );
  });

  it('has an export’s made at once, also those that were waiting for their turn, and no others', async () => {
    const pictures = underWay();
    draw(0, 40);
    await settle();
    void images.drawWithImages(() => draw(20, 60), { leftMs: 1 });
    await settle();
    expect(equationPicture.mock.calls.map(([set]) => set.html).sort()).toEqual(
      [...Array.from({ length: 8 }, (_, i) => i), ...Array.from({ length: 40 }, (_, i) => i + 20)].map((i) => `x_{${i}}`).sort(),
    );
    for (let i = 0; i < 40; i++) await pictures.finish();
    expect(pictures.count(), 'eight at a time again').toBe(8);
    while (pictures.count() > 0) await pictures.finish();
    expect(equationPicture).toHaveBeenCalledTimes(60);
  });

  it('isn’t made after it was let go of', async () => {
    const pictures = underWay();
    draw(0, 108);
    await settle();
    labels.labelEquation('y', '#000');
    await settle();
    while (pictures.count() > 0) await pictures.finish();
    const made = equationPicture.mock.calls.map(([set]) => set.html);
    expect(made).toContain('y');
    expect(made, 'the ninth, waiting when it went').not.toContain('x_{8}');
    expect(made).toHaveLength(108);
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

  it('keeps the canvas’s when a diagram in the writing is drawn beside it, and the last diagram’s', async () => {
    const canvas = () => Array.from({ length: 150 }, (_, i) => labels.labelEquation(`c_{${i}}`, '#000').state);
    const diagram = (name: string) => images.drawWithImages(() => void Array.from({ length: 12 }, (_, i) => labels.labelEquation(`${name}_{${i}}`, '#000')));
    canvas();
    await settle();
    canvas();
    await settle();
    equationPicture.mockClear();
    const made = [];
    for (const name of ['d', 'd', 'e', 'f', 'd']) {
      await diagram(name);
      await settle();
      made.push(equationPicture.mock.calls.length);
    }
    expect(made, 'the last diagram’s are kept, those before it aren’t').toEqual([12, 12, 24, 36, 48]);
    expect(canvas().every((state) => state === 'ready')).toBe(true);
    expect(equationPicture, 'none of the canvas’s').toHaveBeenCalledTimes(48);

    await settle();

    // As a rule a diagram shows what is on the canvas too.
    await diagram('c');
    await diagram('g');
    await settle();
    expect(canvas().every((state) => state === 'ready')).toBe(true);
    expect(equationPicture, 'only those of the last diagram').toHaveBeenCalledTimes(60);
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

describe('a drawing that waits for its equations', () => {
  const draw = (...names: string[]) => () => names.forEach((name) => labels.labelEquation(name, '#000'));

  it('is drawn again once they’re all ready', async () => {
    const states: string[] = [];
    const missing = await images.drawWithImages(() => {
      states.push(`${labels.labelEquation('a', '#000').state} ${labels.labelEquation('b', '#000').state}`);
    });
    expect(missing).toEqual([]);
    expect(states).toEqual(['loading loading', 'ready ready']);
  });

  it('is drawn once when there’s nothing to wait for', async () => {
    await images.drawWithImages(draw('a'));
    const again = vi.fn(draw('a'));
    await images.drawWithImages(again);
    expect(again).toHaveBeenCalledTimes(1);
  });

  it('waits for the colour it asked for, not for another’s that stands in', async () => {
    await images.drawWithImages(draw('a'));
    const drawn: unknown[] = [];
    await images.drawWithImages(() => drawn.push(labels.labelEquation('a', '#fff').picture));
    expect(drawn).toEqual([picture('a', '#000'), picture('a', '#fff')]);
  });

  it('goes without one that takes too long, and can tell when it has come', async () => {
    vi.useFakeTimers();
    let finish = () => {};
    setEquation.mockImplementation((latex) => new Promise((resolve) => (finish = () => resolve({ html: latex } as unknown as SetEquation))));
    const result = images.drawWithImages(draw('a'), { leftMs: 1000 });
    await vi.advanceTimersByTimeAsync(1000);
    const [late] = await result;
    expect([late!.equation, late!.ready(), late!.loading()]).toEqual([true, false, true]);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect([late!.ready(), late!.loading()]).toEqual([true, false]);
  });

  it('has an unreadable one as it is, and doesn’t wait for one that failed', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    setEquation.mockResolvedValueOnce(null);
    const bad = images.drawWithImages(draw('bad'));
    await vi.advanceTimersByTimeAsync(20);
    expect(await bad).toEqual([]);

    setEquation.mockRejectedValue(new Error('offline'));
    const result = images.drawWithImages(draw('gone'));
    await vi.advanceTimersByTimeAsync(20);
    const [gone] = await result;
    await vi.advanceTimersByTimeAsync(0);
    expect([gone!.ready(), gone!.loading()]).toEqual([false, false]);
    // After a while it can be asked for again, and whoever went without it is told to look.
    const look = vi.fn(() => gone!.ready());
    labels.onEquationReady(look);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(look).toHaveLastReturnedWith(true);
  });

  it('gives one that failed before another try, which the canvas doesn’t', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    setEquation.mockRejectedValueOnce(new Error('offline'));
    draw('x')();
    await settle();
    expect(labels.labelEquation('x', '#000').state).toBe('failed');
    expect(await images.drawWithImages(draw('x'))).toEqual([]);
    expect(setEquation).toHaveBeenCalledTimes(2);
  });

  it('keeps its equations while the canvas draws others', async () => {
    const crowd = Array.from({ length: 140 }, (_, i) => `x_${i}`);
    let release: () => void = () => {};
    const slow = new Promise<void>((resolve) => (release = resolve));
    setEquation.mockImplementation(async (latex) => {
      if (latex === 'x_139') await slow;
      return { html: latex } as unknown as SetEquation;
    });
    const result = images.drawWithImages(draw(...crowd));
    await settle();
    labels.labelEquation('on the canvas', '#000');
    await settle();
    release();
    expect(await result).toEqual([]);
    expect(setEquation.mock.calls.filter(([latex]) => latex === 'x_0').length, 'none was dropped and made again').toBe(1);
  });
});
