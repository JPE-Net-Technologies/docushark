/**
 * Tests for the citation Tiptap nodes (JP-89 slice 4).
 *
 * Headless via `new Editor` in jsdom (modelled on
 * `src/collaboration/YjsDocument.prose.test.ts`; there is no `@tiptap/html` dep).
 * Covers the schema round-trip (sync `renderHTML`/`parseHTML`) and the live,
 * store-reactive `nodeView` rendering (async, real citation-js + bundled CSL).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { CitationInline, Bibliography, citedRefIdsOf, plainClusterRefIds } from './CitationExtension';
import { useReferenceStore } from '../store/referenceStore';
import type { CSLItem } from '../types/Citation';

const extensions = [StarterKit.configure({ history: false }), CitationInline, Bibliography];

const smith: CSLItem = {
  id: 'smith2020',
  type: 'article-journal',
  title: 'On the Behaviour of Things',
  author: [{ family: 'Smith', given: 'Jane' }],
  issued: { 'date-parts': [[2020]] },
};

function makeEditor(): { editor: Editor; element: HTMLElement } {
  const element = document.createElement('div');
  document.body.appendChild(element);
  const editor = new Editor({ element, extensions, content: '<p></p>' });
  return { editor, element };
}

/** Poll the DOM until `predicate` passes or we time out. */
async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

beforeEach(() => useReferenceStore.getState().clear());

describe('citation schema round-trip', () => {
  it('setCitation inserts an inline node carrying the refId', () => {
    const { editor, element } = makeEditor();
    editor.commands.setCitation('smith2020', '12');

    const html = editor.getHTML();
    expect(html).toContain('data-citation');
    expect(html).toContain('data-ref-id="smith2020"');
    expect(html).toContain('data-locator="12"');

    editor.destroy();
    element.remove();
  });

  it('parses citation HTML back into a node, preserving refId', () => {
    const { editor, element } = makeEditor();
    editor.commands.setContent('<p><span data-citation data-ref-id="doe2019"></span></p>');

    let found: { refId: unknown } | null = null;
    editor.state.doc.descendants((node) => {
      if (node.type.name === 'citationInline') found = { refId: node.attrs['refId'] };
    });
    expect(found).not.toBeNull();
    expect(found!.refId).toBe('doe2019');

    editor.destroy();
    element.remove();
  });

  it('insertBibliography inserts a bibliography block', () => {
    const { editor, element } = makeEditor();
    editor.commands.insertBibliography();
    expect(editor.getHTML()).toContain('data-bibliography');

    editor.destroy();
    element.remove();
  });
});

describe('citation nodeView (live, store-reactive)', () => {
  it('renders the formatted citation and re-renders on style change', async () => {
    useReferenceStore.getState().addReference(smith);
    const { editor, element } = makeEditor();
    editor.commands.setCitation('smith2020');

    const cite = () => element.querySelector('.citation-inline');
    await waitFor(() => (cite()?.textContent ?? '').includes('Smith'));
    expect(cite()?.textContent).toContain('2020'); // APA author-date

    useReferenceStore.getState().setStyle('vancouver');
    await waitFor(() => /\d/.test(cite()?.textContent ?? '') && !(cite()?.textContent ?? '').includes('Smith'));
    expect(cite()?.textContent).not.toContain('Smith'); // numeric style

    editor.destroy();
    element.remove();
  });

  it('shows a placeholder for a missing reference', async () => {
    const { editor, element } = makeEditor();
    editor.commands.setCitation('does-not-exist');
    const cite = () => element.querySelector('.citation-inline');
    await waitFor(() => (cite()?.textContent ?? '') === '[?]');
    expect(cite()?.textContent).toBe('[?]');

    editor.destroy();
    element.remove();
  });

  it('drops a format still running when its reference is removed', async () => {
    useReferenceStore.getState().addReference(smith);
    const { editor, element } = makeEditor();
    editor.commands.setCitation('smith2020');
    // Removed before the formatter answers.
    useReferenceStore.getState().removeReference('smith2020');
    const cite = () => element.querySelector('.citation-inline');

    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(cite()?.textContent).toBe('[?]');
    expect(editor.getHTML()).not.toContain('data-label');

    editor.destroy();
    element.remove();
  });

  it('bibliography renders entries and reacts to added references', async () => {
    const { editor, element } = makeEditor();
    // Default scope is cited-only, so cite smith up front (ref not in the store
    // yet → renders [?]); the bibliography lists it once the ref is added.
    editor.commands.insertContent('Body text. ');
    editor.commands.setCitation('smith2020');
    editor.commands.insertBibliography();
    const bib = () => element.querySelector('.bibliography-content');

    await waitFor(() => (bib()?.textContent ?? '').includes('No references'));

    useReferenceStore.getState().addReference(smith);
    await waitFor(() => (bib()?.textContent ?? '').includes('Smith'));
    expect(bib()?.textContent).toContain('Behaviour of Things');

    editor.destroy();
    element.remove();
  });
});

describe('citation hover card (JP-89 delight slice)', () => {
  it('shows a card with the reference on hover and hides it on leave', async () => {
    useReferenceStore.getState().addReference(smith);
    const { editor, element } = makeEditor();
    editor.commands.setCitation('smith2020');

    const cite = element.querySelector('.citation-inline') as HTMLElement;
    expect(cite).not.toBeNull();

    cite.dispatchEvent(new MouseEvent('mouseenter'));
    // Card appears after the dwell delay, painted synchronously with the cheap
    // preview text (no need to await the async CSL format).
    await waitFor(() => {
      const card = document.querySelector('.citation-card') as HTMLElement | null;
      return !!card && card.style.display === 'block' && (card.textContent ?? '').includes('Smith');
    });

    cite.dispatchEvent(new MouseEvent('mouseleave'));
    const card = document.querySelector('.citation-card') as HTMLElement | null;
    expect(card?.style.display).toBe('none');

    editor.destroy();
    element.remove();
  });
});

describe('cited-only bibliography (JP-89 delight slice)', () => {
  const doe: CSLItem = {
    id: 'doe2019',
    type: 'book',
    title: 'A Treatise',
    author: [{ family: 'Doe', given: 'John' }],
    issued: { 'date-parts': [[2019]] },
  };

  it('defaults to cited-only: lists a ref only once it is cited', async () => {
    useReferenceStore.getState().addReference(smith);
    const { editor, element } = makeEditor();
    editor.commands.insertContent('Body text. '); // non-empty para so the bib appends after it
    editor.commands.insertBibliography();
    const content = () => element.querySelector('.bibliography-content');

    // Ref exists but is not cited → cited-only shows the empty-cited message.
    await waitFor(() => (content()?.textContent ?? '').includes('No citations in this document'));

    editor.commands.focus('start'); // caret into the paragraph (not on the bib node)
    editor.commands.setCitation('smith2020');
    await waitFor(() => (content()?.textContent ?? '').includes('Smith'));

    editor.destroy();
    element.remove();
  });

  it('the All toggle shows uncited references and persists data-scope', async () => {
    useReferenceStore.getState().addReference(smith); // uncited
    useReferenceStore.getState().addReference(doe); // uncited
    const { editor, element } = makeEditor();
    editor.commands.insertBibliography();
    const content = () => element.querySelector('.bibliography-content');
    await waitFor(() => (content()?.textContent ?? '').includes('No citations in this document'));

    // Default scope emits no data-scope attr (clean serialization).
    expect(editor.getHTML()).not.toContain('data-scope');

    const allBtn = [...element.querySelectorAll('.bibliography-scope-btn')].find(
      (b) => b.textContent === 'All references',
    ) as HTMLButtonElement;
    expect(allBtn).toBeTruthy();
    allBtn.click();

    await waitFor(() => (content()?.textContent ?? '').includes('Smith') && (content()?.textContent ?? '').includes('Doe'));
    expect(editor.getHTML()).toContain('data-scope="all"');

    editor.destroy();
    element.remove();
  });

  it('round-trips the scope attr through getHTML → setContent', () => {
    useReferenceStore.getState().addReference(smith);
    const { editor, element } = makeEditor();
    editor.commands.insertBibliography();
    // Force scope=all via a node-attr update (the toggle's effect).
    let pos = -1;
    editor.state.doc.descendants((n, p) => {
      if (n.type.name === 'bibliography') pos = p;
    });
    editor.view.dispatch(
      editor.state.tr.setNodeMarkup(pos, undefined, {
        ...editor.state.doc.nodeAt(pos)!.attrs,
        scope: 'all',
      }),
    );
    const html = editor.getHTML();
    expect(html).toContain('data-scope="all"');

    const { editor: e2, element: el2 } = makeEditor();
    e2.commands.setContent(html);
    let scope: unknown = null;
    e2.state.doc.descendants((n) => {
      if (n.type.name === 'bibliography') scope = n.attrs['scope'];
    });
    expect(scope).toBe('all');

    editor.destroy();
    element.remove();
    e2.destroy();
    el2.remove();
  });
});

describe('citation projection — getHTML self-contained (JP-89 slice 5.5)', () => {
  it('caches the formatted citation into getHTML (refId + label)', async () => {
    useReferenceStore.getState().addReference(smith);
    const { editor, element } = makeEditor();
    editor.commands.setCitation('smith2020');

    const cite = () => element.querySelector('.citation-inline');
    await waitFor(() => (cite()?.textContent ?? '').includes('Smith'));
    // The nodeView writes the label back into the node attr (async microtask).
    await waitFor(() => editor.getHTML().includes('Smith'));

    const html = editor.getHTML();
    expect(html).toContain('data-ref-id="smith2020"');
    expect(html).toContain('Smith'); // formatted text now in the projection
    expect(html).toContain('2020');

    editor.destroy();
    element.remove();
  });

  it('caches the bibliography HTML into getHTML', async () => {
    useReferenceStore.getState().addReference(smith);
    const { editor, element } = makeEditor();
    editor.commands.setCitation('smith2020'); // cited-only default → cite it first
    editor.commands.insertBibliography();

    await waitFor(() => editor.getHTML().includes('Smith'));
    expect(editor.getHTML()).toContain('data-bibliography');
    expect(editor.getHTML()).toContain('Smith');

    editor.destroy();
    element.remove();
  });

  // Regression guard for the foundation: a save→load round-trip
  // (getHTML → setContent into a fresh editor) must preserve BOTH custom nodes.
  // The bibliography previously vanished on reload (reserved `content` attr +
  // DOM-node renderHTML + duplicated/newline'd serialization).
  it('survives a getHTML → setContent round-trip (bibliography node + cached html)', async () => {
    useReferenceStore.getState().addReference(smith);
    const { editor, element } = makeEditor();
    editor.commands.setCitation('smith2020'); // cited-only default → cite it first
    editor.commands.insertBibliography();
    await waitFor(() => editor.getHTML().includes('Smith'));
    const html = editor.getHTML();

    const { editor: e2, element: el2 } = makeEditor();
    e2.commands.setContent(html);

    let bibCount = 0;
    let bibHtml = '';
    e2.state.doc.descendants((n) => {
      if (n.type.name === 'bibliography') {
        bibCount++;
        bibHtml = (n.attrs['bibHtml'] as string) ?? '';
      }
    });
    expect(bibCount).toBe(1); // node preserved, not dropped
    expect(bibHtml).toContain('Smith'); // cached html preserved in the attribute
    expect(bibHtml).not.toMatch(/[\r\n]/); // single-line (serializer-robust)

    editor.destroy();
    element.remove();
    e2.destroy();
    el2.remove();
  });

  it('tags its write-back transactions as prose projections (silent, no autosave)', async () => {
    useReferenceStore.getState().addReference(smith);
    const { editor, element } = makeEditor();

    let projectionTxns = 0;
    editor.on('transaction', ({ transaction }) => {
      if (transaction.getMeta('proseProjection') === true) projectionTxns++;
    });

    editor.commands.setCitation('smith2020');
    editor.commands.insertBibliography();
    // Wait for both nodeViews to format + write back.
    await waitFor(() => projectionTxns >= 2);
    expect(projectionTxns).toBeGreaterThanOrEqual(2);

    editor.destroy();
    element.remove();
  });

  it('emits clean data-* serialization (no reserved/bare attrs, childless bib)', async () => {
    useReferenceStore.getState().addReference(smith);
    const { editor, element } = makeEditor();
    editor.commands.setCitation('smith2020');
    editor.commands.insertBibliography();
    await waitFor(() => editor.getHTML().includes('data-bib-html'));
    const html = editor.getHTML();

    // No reserved/auto-rendered bare attributes leaked.
    expect(html).not.toMatch(/<span[^>]*\srefid=/);
    expect(html).not.toMatch(/<span[^>]*\slabel=/);
    expect(html).not.toMatch(/<div[^>]*\scontent=/);
    // Bibliography is a childless div carrying its cached html in a data attr.
    expect(html).toMatch(/<div data-bib-html="[^"]*"[^>]*><\/div>|<div[^>]*data-bib-html="[^"]*"[^>]*><\/div>/);

    editor.destroy();
    element.remove();
  });

  it('re-labels the projection when the style changes', async () => {
    useReferenceStore.getState().addReference(smith);
    const { editor, element } = makeEditor();
    editor.commands.setCitation('smith2020');
    await waitFor(() => editor.getHTML().includes('Smith'));

    useReferenceStore.getState().setStyle('vancouver');
    // Numeric style → the cached label becomes a number, no author name.
    await waitFor(() => /data-label="[^"]*\d[^"]*"/.test(editor.getHTML()) && !editor.getHTML().includes('Smith'));
    expect(editor.getHTML()).not.toContain('Smith');

    editor.destroy();
    element.remove();
  });

  it('round-trips the cached label through parse (label preserved)', async () => {
    useReferenceStore.getState().addReference(smith);
    const { editor, element } = makeEditor();
    editor.commands.setCitation('smith2020');
    await waitFor(() => editor.getHTML().includes('Smith'));
    const html = editor.getHTML();

    const { editor: editor2, element: el2 } = makeEditor();
    editor2.commands.setContent(html);
    let label: unknown = null;
    editor2.state.doc.descendants((n) => {
      if (n.type.name === 'citationInline') label = n.attrs['label'];
    });
    expect(label).toContain('Smith');

    editor.destroy();
    element.remove();
    editor2.destroy();
    el2.remove();
  });

  it('paints the cached label on mount without waiting on the format chunk', () => {
    // A reload scenario: the ref isn't in the store, but the node carries a
    // cached label — it must show immediately (resilient to a slow/failed chunk).
    const { editor, element } = makeEditor();
    editor.commands.setContent(
      '<p><span data-citation data-ref-id="x" data-label="(Cached, 2020)"></span></p>',
    );
    // Synchronous — no await, no store entry, no format chunk.
    expect(element.querySelector('.citation-inline')?.textContent).toBe('(Cached, 2020)');

    editor.destroy();
    element.remove();
  });

  it('keeps the label write-back out of the undo stack', async () => {
    useReferenceStore.getState().addReference(smith);
    // History on (default StarterKit) so undo() exists — the local editor's setup.
    const element = document.createElement('div');
    document.body.appendChild(element);
    const editor = new Editor({
      element,
      extensions: [StarterKit, CitationInline, Bibliography],
      content: '<p></p>',
    });
    editor.commands.setCitation('smith2020');
    await waitFor(() => editor.getHTML().includes('Smith'));

    // A single undo should remove the citation itself, not undo a label tweak
    // (the write-back uses addToHistory:false, so it isn't its own undo step).
    editor.commands.undo();
    let hasCitation = false;
    editor.state.doc.descendants((n) => {
      if (n.type.name === 'citationInline') hasCitation = true;
    });
    expect(hasCitation).toBe(false);

    editor.destroy();
    element.remove();
  });
});

describe('a citation written by a newer build (DSK-235)', () => {
  const lamport: CSLItem = {
    id: 'lamport1994',
    type: 'book',
    title: 'A Document Preparation System',
    author: [{ family: 'Lamport', given: 'Leslie' }],
    issued: { 'date-parts': [[1994]] },
  };
  /** A cluster citing smith2020 then lamport1994, as DSK-239 will write it. */
  const cluster =
    '<span data-citation data-ref-id="smith2020" data-label="[1, 2]" ' +
    'data-items="[{&quot;refId&quot;:&quot;smith2020&quot;},{&quot;refId&quot;:&quot;lamport1994&quot;}]">[1, 2]</span>';

  it('lists every refId a citation cites, once each', () => {
    const items = JSON.stringify([{ refId: 'a' }, { refId: 'b' }, { refId: 'b' }, { other: 1 }]);
    expect(citedRefIdsOf({ refId: 'a', items })).toEqual(['a', 'b']);
    expect(citedRefIdsOf({ refId: 'a', items: 'not json' })).toEqual(['a']);
    expect(citedRefIdsOf({ refId: 'a', items: '{"refId":"b"}' })).toEqual(['a']);
    expect(citedRefIdsOf({ refId: '', items: null })).toEqual([]);
  });

  it('formats only a cluster that holds nothing but references', () => {
    expect(plainClusterRefIds(JSON.stringify([{ refId: 'a' }, { refId: 'b' }]))).toEqual(['a', 'b']);
    expect(plainClusterRefIds(JSON.stringify([{ refId: 'a' }]))).toEqual(['a']);
    for (const items of [
      'not json',
      '{"refId":"a"}',
      '[]',
      '[null]',
      '["a"]',
      '[{"refId":""}]',
      '[{"refId":7}]',
      '[{"refId":"a"},{"refId":"b","locator":"4"}]',
      '[{"refId":"a","aFieldFromLater":true}]',
    ]) {
      expect(plainClusterRefIds(items), items).toBeNull();
    }
  });

  it('formats a cluster from all its references, never from its first alone', async () => {
    useReferenceStore.getState().addReference(smith);
    useReferenceStore.getState().addReference(lamport);
    const { editor, element } = makeEditor();
    editor.commands.setContent(`<p>${cluster} and <span data-citation data-ref-id="smith2020"></span></p>`);

    const cites = () => element.querySelectorAll('.citation-inline');
    await waitFor(() => (cites()[0]?.textContent ?? '').includes('Lamport') && (cites()[1]?.textContent ?? '').includes('Smith'));
    // APA orders a cluster by author.
    expect(cites()[0]?.textContent).toBe('(Lamport, 1994; Smith, 2020)');
    expect(cites()[1]?.textContent).toBe('(Smith, 2020)');
    await waitFor(() => editor.getHTML().includes('data-label="(Lamport, 1994; Smith, 2020)"'));
    expect(editor.getHTML()).toContain('data-items="[{&quot;refId&quot;:&quot;smith2020&quot;},{&quot;refId&quot;:&quot;lamport1994&quot;}]"');

    editor.destroy();
    element.remove();
  });

  it('counts every reference in a cluster as cited in the bibliography', async () => {
    useReferenceStore.getState().addReference(smith);
    useReferenceStore.getState().addReference(lamport);
    const { editor, element } = makeEditor();
    editor.commands.setContent(`<p>See ${cluster}.</p>`);
    editor.commands.focus('end');
    editor.commands.insertBibliography();
    const content = () => element.querySelector('.bibliography-content');
    await waitFor(() => (content()?.textContent ?? '').includes('Lamport'));
    expect(content()?.textContent).toContain('Smith');

    editor.destroy();
    element.remove();
  });

  it('formats a citation that becomes a cluster as the cluster, once every reference is there', async () => {
    useReferenceStore.getState().addReference(smith);
    const { editor, element } = makeEditor();
    editor.commands.setCitation('smith2020');
    const cite = () => element.querySelector<HTMLElement>('.citation-inline');
    await waitFor(() => (cite()?.textContent ?? '').includes('Smith'));

    // Someone makes it a cluster (as a remote change would), citing a
    // reference this library doesn't have yet.
    let pos = -1;
    editor.state.doc.descendants((node, at) => {
      if (node.type.name === 'citationInline') pos = at;
    });
    const items = JSON.stringify([{ refId: 'smith2020' }, { refId: 'lamport1994' }]);
    const attrs = { ...editor.state.doc.nodeAt(pos)!.attrs, items, label: '[1, 2]' };
    editor.view.dispatch(editor.state.tr.setNodeMarkup(pos, undefined, attrs));
    // One reference short, it shows the label it came with.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(cite()?.textContent).toBe('[1, 2]');
    expect(cite()?.title).toBe('Missing reference');
    expect(editor.getHTML()).toContain('data-label="[1, 2]"');

    // With the reference added, it formats the whole cluster.
    useReferenceStore.getState().addReference(lamport);
    await waitFor(() => cite()?.textContent === '(Lamport, 1994; Smith, 2020)');
    expect(cite()?.hasAttribute('title')).toBe(false);
    await waitFor(() => editor.getHTML().includes('data-label="(Lamport, 1994; Smith, 2020)"'));

    editor.destroy();
    element.remove();
  });

  it('shows the label a newer build gives a cluster with a page or a prefix, and formats the rest itself', async () => {
    useReferenceStore.getState().addReference(smith);
    useReferenceStore.getState().addReference(lamport);
    const { editor, element } = makeEditor();
    // This build can't format a page number in a cluster yet.
    const paged =
      '<span data-citation data-ref-id="smith2020" data-label="[1, p. 4; 2]" ' +
      'data-items="[{&quot;refId&quot;:&quot;smith2020&quot;,&quot;locator&quot;:&quot;4&quot;},{&quot;refId&quot;:&quot;lamport1994&quot;}]">[1, p. 4; 2]</span>';
    editor.commands.setContent(`<p>${paged} and ${cluster} and <span data-citation data-ref-id="smith2020"></span></p>`);
    const cites = () => element.querySelectorAll('.citation-inline');
    await waitFor(() => (cites()[1]?.textContent ?? '').includes('Lamport') && (cites()[2]?.textContent ?? '').includes('Smith'));
    expect(cites()[0]?.textContent).toBe('[1, p. 4; 2]');
    const formatted = [cites()[1]?.textContent, cites()[2]?.textContent];

    // A newer build re-labels all three (another style), as a remote change
    // would. The clusters' items stay as they were.
    const positions: number[] = [];
    editor.state.doc.descendants((node, at) => {
      if (node.type.name === 'citationInline') positions.push(at);
    });
    const relabel: Array<[number, string]> = [
      [positions[0]!, '(Smith 2020, 4; Lamport 1994)'],
      [positions[1]!, 'written elsewhere'],
      [positions[2]!, 'written elsewhere too'],
    ];
    let tr = editor.state.tr;
    for (const [pos, label] of relabel) tr = tr.setNodeMarkup(pos, undefined, { ...tr.doc.nodeAt(pos)!.attrs, label });
    editor.view.dispatch(tr);

    expect(cites()[0]?.textContent).toBe('(Smith 2020, 4; Lamport 1994)');
    // This build formats a plain cluster and a plain citation from their
    // references, not from their labels.
    expect([cites()[1]?.textContent, cites()[2]?.textContent]).toEqual(formatted);

    editor.destroy();
    element.remove();
  });

  it('drops a format still running when the citation becomes a cluster with a page', async () => {
    useReferenceStore.getState().addReference(smith);
    useReferenceStore.getState().addReference(lamport);
    const { editor, element } = makeEditor();
    editor.commands.setCitation('smith2020');
    // Changed before the formatter answers, as a remote change could.
    let pos = -1;
    editor.state.doc.descendants((node, at) => {
      if (node.type.name === 'citationInline') pos = at;
    });
    const items = JSON.stringify([{ refId: 'smith2020', locator: '4' }, { refId: 'lamport1994' }]);
    const attrs = { ...editor.state.doc.nodeAt(pos)!.attrs, items, label: '[1, p. 4; 2]' };
    editor.view.dispatch(editor.state.tr.setNodeMarkup(pos, undefined, attrs));
    const cite = () => element.querySelector('.citation-inline');

    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(cite()?.textContent).toBe('[1, p. 4; 2]');
    expect(editor.getHTML()).toContain('data-label="[1, p. 4; 2]"');

    editor.destroy();
    element.remove();
  });

  it('keeps the cached label of a cluster with a locator, prefix, suffix or suppressed author', async () => {
    useReferenceStore.getState().addReference(smith);
    useReferenceStore.getState().addReference(lamport);
    const extras = [{ locator: '12' }, { prefix: 'see' }, { suffix: 'and others' }, { suppressAuthor: true }];
    const spans = extras.map((extra, i) => {
      const items = JSON.stringify([{ refId: 'smith2020', ...extra }, { refId: 'lamport1994' }]).replace(/"/g, '&quot;');
      return `<span data-citation data-ref-id="smith2020" data-label="kept ${i}" data-items="${items}">kept ${i}</span>`;
    });
    const { editor, element } = makeEditor();
    editor.commands.setContent(`<p>${spans.join(' ')} <span data-citation data-ref-id="lamport1994"></span></p>`);
    const cites = () => Array.from(element.querySelectorAll('.citation-inline'));
    // The plain citation proves formatting ran.
    await waitFor(() => (cites()[4]?.textContent ?? '').includes('Lamport'));
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(cites().slice(0, 4).map((el) => el.textContent)).toEqual(['kept 0', 'kept 1', 'kept 2', 'kept 3']);
    for (let i = 0; i < 4; i++) expect(editor.getHTML()).toContain(`data-label="kept ${i}"`);

    editor.destroy();
    element.remove();
  });

  it('shows [?] for a cluster with a missing reference and nothing cached', async () => {
    useReferenceStore.getState().addReference(smith);
    const { editor, element } = makeEditor();
    const items = JSON.stringify([{ refId: 'smith2020' }, { refId: 'gone' }]).replace(/"/g, '&quot;');
    editor.commands.setContent(`<p><span data-citation data-ref-id="smith2020" data-items="${items}"></span></p>`);
    const cite = () => element.querySelector<HTMLElement>('.citation-inline');

    await waitFor(() => cite()?.textContent === '[?]');
    expect(cite()?.title).toBe('Missing reference');

    editor.destroy();
    element.remove();
  });

  it('re-formats a cluster when the style changes', async () => {
    useReferenceStore.getState().addReference(smith);
    useReferenceStore.getState().addReference(lamport);
    const { editor, element } = makeEditor();
    editor.commands.setContent(`<p>${cluster}</p>`);
    const cite = () => element.querySelector('.citation-inline');
    await waitFor(() => cite()?.textContent === '(Lamport, 1994; Smith, 2020)');

    useReferenceStore.getState().setStyle('chicago');
    // Chicago keeps the order the writer gave.
    await waitFor(() => cite()?.textContent === '(Smith 2020; Lamport 1994)');
    await waitFor(() => editor.getHTML().includes('data-label="(Smith 2020; Lamport 1994)"'));

    editor.destroy();
    element.remove();
  });

  it("never writes a cluster's label onto another citation of its first reference", async () => {
    useReferenceStore.getState().addReference(smith);
    useReferenceStore.getState().addReference(lamport);
    // Hold the label write-backs so the document can change underneath one.
    const held: Array<() => void> = [];
    const spy = vi.spyOn(globalThis, 'queueMicrotask').mockImplementation((task) => {
      held.push(task);
    });
    try {
      const { editor, element } = makeEditor();
      editor.commands.setContent(`<p>${cluster.replace(' data-label="[1, 2]"', '').replace('>[1, 2]<', '><')}</p>`);
      const cite = () => element.querySelector('.citation-inline');
      await waitFor(() => cite()?.textContent === '(Lamport, 1994; Smith, 2020)');
      expect(held.length).toBeGreaterThan(0);

      // Meanwhile the cluster becomes a citation of smith2020 alone.
      let pos = -1;
      editor.state.doc.descendants((node, at) => {
        if (node.type.name === 'citationInline') pos = at;
      });
      const attrs = { ...editor.state.doc.nodeAt(pos)!.attrs, items: null, label: '' };
      editor.view.dispatch(editor.state.tr.setNodeMarkup(pos, undefined, attrs));
      for (const task of held.splice(0)) task();

      expect(editor.getHTML()).not.toContain('Lamport');

      editor.destroy();
      element.remove();
    } finally {
      spy.mockRestore();
    }
  });

  it('shows no hover card for a cluster of several references', async () => {
    useReferenceStore.getState().addReference(smith);
    useReferenceStore.getState().addReference(lamport);
    const { editor, element } = makeEditor();
    // A newer build may also write `items` for one reference (with a prefix).
    const single =
      '<span data-citation data-ref-id="smith2020" data-label="see Smith, 2020" ' +
      'data-items="[{&quot;refId&quot;:&quot;smith2020&quot;,&quot;prefix&quot;:&quot;see&quot;}]">see Smith, 2020</span>';
    editor.commands.setContent(`<p>${cluster} and ${single}</p>`);
    const [several, one] = Array.from(element.querySelectorAll<HTMLElement>('.citation-inline'));
    const shown = () => (document.querySelector('.citation-card') as HTMLElement | null)?.style.display === 'block';

    // The card would describe only the cluster's first reference.
    several!.dispatchEvent(new MouseEvent('mouseenter'));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(shown()).toBe(false);
    several!.dispatchEvent(new MouseEvent('mouseleave'));

    // The same dwell over a citation of one reference shows its card.
    one!.dispatchEvent(new MouseEvent('mouseenter'));
    await waitFor(shown);
    one!.dispatchEvent(new MouseEvent('mouseleave'));

    editor.destroy();
    element.remove();
  });
});
