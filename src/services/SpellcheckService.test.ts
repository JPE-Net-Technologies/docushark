/**
 * Tests for the built-in spell-check service. The module keeps a singleton
 * dictionary, so each test re-imports it fresh via `vi.resetModules()` (the
 * dictionary store with it, so both share one instance). `nspell` and `fetch`
 * are mocked so the tests don't load the real 550KB dictionary; the real one
 * is exercised in `spellTokens.dictionary.test.ts`.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';

interface FakeSpell {
  add: Mock;
  remove: Mock;
  personal: Mock;
}

const h = vi.hoisted(() => ({ last: null as FakeSpell | null }));

// Fake nspell — built inside the factory so it survives vi.mock hoisting.
// Case works as in Hunspell: a lowercase entry accepts "Hello" and "HELLO",
// but a word added in mixed case ("DocuShark") matches only as written.
vi.mock('nspell', () => ({
  default: vi.fn(() => {
    const known = new Set(['hello', 'world', 'café']);
    const sp = {
      correct: (w: string) => known.has(w) || known.has(w.toLowerCase()),
      suggest: (w: string) => (w.toLowerCase().startsWith('wrl') ? ['world'] : []),
      add: vi.fn((w: string) => known.add(w)),
      remove: vi.fn((w: string) => known.delete(w)),
      personal: vi.fn((text: string) => {
        for (const line of text.split('\n')) if (line) known.add(line.split('/')[0]!);
      }),
    };
    h.last = sp;
    return sp;
  }),
}));

/** Serve the dictionary files; `supplement` false makes only the supplement fail. */
function stubFetch(ok: boolean, { supplement = true }: { supplement?: boolean } = {}) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const isSupplement = url.endsWith('en-supplement.txt');
      const served = ok && (supplement || !isSupplement);
      return {
        ok: served,
        status: served ? 200 : 404,
        text: async () => (isSupplement ? 'frontend/cat\nwebhook/cat\n' : 'DATA'),
      };
    }),
  );
}

async function load() {
  const { SpellcheckService } = await import('./SpellcheckService');
  const { useSpellingDictionaryStore } = await import('../store/spellingDictionaryStore');
  return { SpellcheckService, dictionary: useSpellingDictionaryStore };
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  localStorage.clear();
  h.last = null;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('SpellcheckService', () => {
  it('prepares, becomes ready, and flags unknown words', async () => {
    stubFetch(true);
    const { SpellcheckService } = await load();

    expect(SpellcheckService.isReady()).toBe(false);
    await SpellcheckService.prepare();
    expect(SpellcheckService.isReady()).toBe(true);

    expect(SpellcheckService.isMisspelled('hello')).toBe(false);
    expect(SpellcheckService.isMisspelled('wrold')).toBe(true);
    expect(SpellcheckService.suggest('wrld')).toContain('world');
  });

  it('prepare() is idempotent — loads the dictionary once', async () => {
    stubFetch(true);
    const { SpellcheckService } = await load();
    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;

    await Promise.all([SpellcheckService.prepare(), SpellcheckService.prepare()]);
    await SpellcheckService.prepare();

    // Three files fetched (en.aff, en.dic and the supplement), never re-fetched.
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('returns null and stays not-ready on load failure, without throwing', async () => {
    stubFetch(false);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { SpellcheckService } = await load();

    const result = await SpellcheckService.prepare();
    expect(result).toBeNull();
    expect(SpellcheckService.isReady()).toBe(false);
    // Safe no-op queries when the dictionary never loaded.
    expect(SpellcheckService.isMisspelled('whatever')).toBe(false);
    expect(SpellcheckService.suggest('whatever')).toEqual([]);
    // The failure is surfaced (not silently swallowed).
    expect(errSpy).toHaveBeenCalled();

    errSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it('adds the word supplement to the dictionary', async () => {
    stubFetch(true);
    const { SpellcheckService } = await load();
    await SpellcheckService.prepare();

    expect(h.last?.personal).toHaveBeenCalledWith('frontend/cat\nwebhook/cat\n');
    expect(SpellcheckService.isMisspelled('frontend')).toBe(false);
  });

  it('still checks spelling when the supplement fails to load', async () => {
    stubFetch(true, { supplement: false });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { SpellcheckService } = await load();

    await SpellcheckService.prepare();
    expect(SpellcheckService.isReady()).toBe(true);
    expect(h.last?.personal).not.toHaveBeenCalled();
    expect(SpellcheckService.isMisspelled('wrold')).toBe(true);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('accepts the words in your dictionary, ignoring case, and flags them again once removed', async () => {
    stubFetch(true);
    const { SpellcheckService, dictionary } = await load();
    await SpellcheckService.prepare();

    expect(SpellcheckService.isMisspelled('docushark')).toBe(true);
    dictionary.getState().addWord('DocuShark');
    expect(SpellcheckService.isMisspelled('docushark')).toBe(false);
    expect(SpellcheckService.isMisspelled('Docushark')).toBe(false);

    dictionary.getState().removeWord('docushark');
    expect(SpellcheckService.isMisspelled('docushark')).toBe(true);
  });

  it('accepts words added before the dictionary loaded', async () => {
    stubFetch(true);
    const { SpellcheckService, dictionary } = await load();
    dictionary.getState().addWord('Yjs');
    await SpellcheckService.prepare();
    expect(SpellcheckService.isMisspelled('Yjs')).toBe(false);
    // And nspell knows it, so it can be suggested.
    expect(h.last?.add).toHaveBeenCalledWith('Yjs');
  });

  it('lends your words to the suggestions, and never removes a real word', async () => {
    stubFetch(true);
    const { SpellcheckService, dictionary } = await load();
    await SpellcheckService.prepare();
    const sp = h.last!;

    dictionary.getState().addWord('Tiptap');
    expect(sp.add).toHaveBeenCalledWith('Tiptap');
    dictionary.getState().removeWord('Tiptap');
    expect(sp.remove).toHaveBeenCalledWith('Tiptap');

    // "Hello" was a dictionary word all along: it isn't added, so removing it
    // from your dictionary can't take it out of nspell's.
    dictionary.getState().addWord('Hello');
    dictionary.getState().removeWord('Hello');
    expect(sp.add).not.toHaveBeenCalledWith('Hello');
    expect(sp.remove).not.toHaveBeenCalledWith('Hello');
    expect(SpellcheckService.isMisspelled('hello')).toBe(false);
  });

  it("replaces one document's own words with the next document's", async () => {
    stubFetch(true);
    const { SpellcheckService } = await load();
    await SpellcheckService.prepare();

    SpellcheckService.setDocumentWords(['Yjs']);
    expect(SpellcheckService.isMisspelled('yjs')).toBe(false);
    SpellcheckService.setDocumentWords([]);
    expect(SpellcheckService.isMisspelled('yjs')).toBe(true);
  });

  it('compares words in their composed form', async () => {
    stubFetch(true);
    const { SpellcheckService } = await load();
    await SpellcheckService.prepare();
    expect(SpellcheckService.isMisspelled('café')).toBe(false);
  });
});
