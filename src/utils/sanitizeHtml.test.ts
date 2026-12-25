/**
 * Markup that stands in for the DOM's own properties.
 *
 * In every browser a form's fields come before the form's properties, by name
 * or id: with `<input name="childNodes">` in it, `form.childNodes` is that
 * input. A document's named pictures and forms do the same to the document. So
 * markup can choose what code reads there, and jsdom, which has none of it, let
 * a cleaner through that browsers didn't. Here a parsed document does as
 * browsers do (HTML, "LegacyOverrideBuiltIns").
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sanitizeBibliographyHtml, sanitizeNoteHtml } from './sanitizeHtml';

const FIELDS = 'button, fieldset, input, object, output, select, textarea';

const goesBy = (el: Element, name: string) => el.getAttribute('name') === name || el.id === name;

/** Several elements with a name are a list, one is itself, and a `select` can be read as its options. */
function standIn(elements: Element[]): unknown {
  if (elements.length > 1) return elements;
  return elements[0]!.tagName === 'SELECT' ? [...elements[0]!.children] : elements[0];
}

function cover(target: Node, prototypes: object[], named: () => Element[]): void {
  for (const name of new Set(named().flatMap((el) => [el.getAttribute('name'), el.id]))) {
    if (!name) continue;
    Object.defineProperty(target, name, {
      configurable: true,
      get() {
        const elements = named().filter((el) => goesBy(el, name));
        if (elements.length > 0) return standIn(elements);
        // They're gone from it by now: its own property again.
        const own = prototypes.map((p) => Object.getOwnPropertyDescriptor(p, name)).find((d) => d);
        return own?.get ? own.get.call(target) : own?.value;
      },
    });
  }
}

function asBrowsersDo(doc: Document): Document {
  const fieldsOf = (form: HTMLFormElement) =>
    [...doc.querySelectorAll(FIELDS)].filter((el) =>
      el.hasAttribute('form') ? el.getAttribute('form') === form.id : el.closest('form') === form,
    );
  for (const form of doc.querySelectorAll('form')) {
    cover(form, [HTMLFormElement.prototype, HTMLElement.prototype, Element.prototype, Node.prototype], () => fieldsOf(form));
  }
  cover(doc, [Document.prototype, Node.prototype], () => [...doc.querySelectorAll('img[name], form[name]')]);
  return doc;
}

beforeEach(() => {
  const parse = DOMParser.prototype.parseFromString;
  vi.spyOn(DOMParser.prototype, 'parseFromString').mockImplementation(function (this: DOMParser, html, type) {
    return asBrowsersDo(parse.call(this, html, type));
  });
});
afterEach(() => vi.restoreAllMocks());

const PICTURE = '<img src=x onerror=alert(1)>';

it('a form in a note is a line of its own, whatever a field in it is named', () => {
  expect(sanitizeNoteHtml('one<form><input name=tagName>two</form>')).toBe('one<div>two</div>');
});

describe.each([
  ['a note', sanitizeNoteHtml],
  ['the bibliography', sanitizeBibliographyHtml],
])('in %s', (_place, sanitize) => {
  it.each([
    ['two fields named childNodes', `one<form><input name=childNodes><input name=childNodes>${PICTURE}two</form>three`],
    ['two with that id', `one<form><button id=childNodes></button><button id=childNodes></button>${PICTURE}two</form>three`],
    ['one field named childNodes', `one<form><input name=childNodes>${PICTURE}two</form>three`],
    ['a list named childNodes', `one<form><select name=childNodes></select>${PICTURE}two</form>three`],
    ['a field named nodeType', `one<form><input name=nodeType>${PICTURE}two</form>three`],
    ['a field named tagName', `one<form><input name=tagName>${PICTURE}two</form>three`],
    ['fields named nodeType and remove', `one<form><input name=nodeType><input name=remove>${PICTURE}two</form>three`],
    ['fields outside the form', `one<form id=f>${PICTURE}two</form><input form=f name=childNodes><input form=f name=childNodes>three`],
    ['a picture named body', `one<img name=body>${PICTURE}two three`],
    ['two pictures named body', `one<img name=body><img name=body>${PICTURE}two three`],
    ['a form named body', `one<form name=body>two</form>${PICTURE}three`],
  ])('%s: nothing runs, and the text stays', (_name, html) => {
    const out = sanitize(html);
    expect(out).not.toMatch(/onerror|<form|<input|<button|<select|name=/i);
    const shown = document.createElement('div');
    shown.innerHTML = out;
    expect(shown.textContent.replace(/\s/g, '')).toBe('onetwothree');
  });

  it('markup nested deeper than calls can go is shown as its text', () => {
    // Browsers stop nesting at some 500 elements, but `<b><div></b>` over and
    // over gets past that: 120 KB of it, and the walk threw in Chromium. jsdom
    // can't parse as much itself, so the throw is made here.
    vi.spyOn(Element.prototype, 'getAttributeNames').mockImplementation(() => {
      throw new RangeError('Maximum call stack size exceeded');
    });
    expect(sanitize(`one<b>${PICTURE}two</b>`)).toBe('onetwo');
  });

  it('reads attributes by name, not as an object for each', () => {
    // 60,000 on one element (300 KB) took Chromium and WebKit ten seconds.
    const objects = vi.spyOn(Element.prototype, 'attributes', 'get');
    expect(sanitize('<a href="https://a.test/" name=x onclick=y>one</a>')).toBe('<a href="https://a.test/">one</a>');
    expect(objects).not.toHaveBeenCalled();
  });

  it('elements that don’t stay cost no more for having much in them', () => {
    // Each `br` was moved once for every `article` around it: 75,000 moves
    // here, and seconds without an answer for a page pasted from the web.
    const before = vi.spyOn(Element.prototype, 'replaceWith');
    const out = sanitize('<article>'.repeat(150) + '<br>'.repeat(500));
    expect(out.match(/<br>/g)).toHaveLength(500);
    expect(before).not.toHaveBeenCalled();
  });
});
