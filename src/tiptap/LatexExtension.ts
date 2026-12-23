/**
 * LaTeX/Math extension for Tiptap.
 *
 * Supports both inline and block math equations using KaTeX. `mathTyping.ts`
 * makes them from what's typed: `$equation$` in a line, `$$equation$$` on its own.
 */

import { Node, mergeAttributes } from '@tiptap/core';
import katex from 'katex';
import { mathTyping } from './mathTyping';

export interface MathOptions {
  HTMLAttributes: Record<string, unknown>;
}

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    math: {
      setMathInline: (latex: string) => ReturnType;
      setMathBlock: (latex: string) => ReturnType;
    };
  }
}

/**
 * Render LaTeX to HTML using KaTeX.
 */
function renderLatex(latex: string, displayMode: boolean): string {
  try {
    return katex.renderToString(latex, {
      displayMode,
      throwOnError: false,
      errorColor: '#cc0000',
      trust: false,
      strict: false,
    });
  } catch {
    return `<span class="math-error">Invalid equation</span>`;
  }
}

/**
 * Inline math node ($...$)
 */
export const MathInline = Node.create<MathOptions>({
  name: 'mathInline',
  group: 'inline',
  inline: true,
  atom: true,

  addOptions() {
    return {
      HTMLAttributes: {},
    };
  },

  addAttributes() {
    return {
      latex: {
        default: '',
        // The stored form is `data-latex` — both this extension's own
        // `renderHTML` and the relay's serializer write it there. Without an
        // explicit `parseHTML`, Tiptap's default attribute parse looks for an
        // attribute literally named `latex`, finds none, and substitutes the
        // default: the node survived every HTML→PM parse with an EMPTY formula
        // (JP-496, found by the cross-language corpus). Live collab was unaffected
        // — the Y.Doc carries attrs directly — so this only bit the paths that
        // re-parse stored HTML: PDF export, the mirror service, version-history
        // preview, and any non-collaborative open.
        parseHTML: (element) => element.getAttribute('data-latex') ?? '',
        // NOTE the attribute merge also writes a bare `latex="…"` alongside the
        // `data-latex` that `renderHTML` emits. That redundancy is deliberate
        // and load-bearing until every client is post-JP-496 (2026-08-14).
        //
        // A client built BEFORE this fix parses the attribute literally named
        // `latex`. Suppressing it here — which the first version of this fix did
        // — means such a client reads an empty formula from a document a newer
        // client saved, and because the prose projection writes its render back,
        // it PERSISTS the loss. Observed: a document's stored HTML went from
        // `data-latex="E = mc^2"` to `data-latex=""` purely by being opened once
        // under a build that could not parse it.
        //
        // The mixed-version window is real — a PWA whose service-worker shell is
        // still the previous build, opening a page another device just saved.
        // Safe to drop the redundancy once no pre-JP-496 client can still be in
        // the wild; the relay ignores unknown attrs either way.
      },
    };
  },

  parseHTML() {
    return [
      {
        tag: 'span[data-math-inline]',
      },
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    const latex = node.attrs['latex'] as string;

    return [
      'span',
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
        'data-math-inline': '',
        'data-latex': latex,
        class: 'math-inline',
        contenteditable: 'false',
      }),
      ['span', { class: 'math-rendered' }],
    ];
  },

  addNodeView() {
    return ({ node, HTMLAttributes }) => {
      const dom = document.createElement('span');
      Object.entries(
        mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
          'data-math-inline': '',
          'data-latex': node.attrs['latex'],
          class: 'math-inline',
          contenteditable: 'false',
        })
      ).forEach(([key, value]) => {
        if (value !== undefined && value !== null) {
          dom.setAttribute(key, String(value));
        }
      });

      dom.innerHTML = renderLatex(node.attrs['latex'] as string, false);

      return {
        dom,
        update: (updatedNode) => {
          if (updatedNode.type.name !== this.name) return false;
          dom.innerHTML = renderLatex(updatedNode.attrs['latex'] as string, false);
          dom.setAttribute('data-latex', updatedNode.attrs['latex'] as string);
          return true;
        },
      };
    };
  },

  addCommands() {
    return {
      setMathInline:
        (latex: string) =>
        ({ commands }) => {
          return commands.insertContent({
            type: this.name,
            attrs: { latex },
          });
        },
    };
  },

  addProseMirrorPlugins() {
    return [mathTyping()];
  },
});

/**
 * Block math node ($$...$$)
 */
export const MathBlock = Node.create<MathOptions>({
  name: 'mathBlock',
  group: 'block',
  atom: true,

  addOptions() {
    return {
      HTMLAttributes: {},
    };
  },

  addAttributes() {
    return {
      latex: {
        default: '',
        // See `MathInline` above — the block half had the identical defect, and
        // keeps the same bare-`latex` compatibility redundancy.
        parseHTML: (element) => element.getAttribute('data-latex') ?? '',
      },
    };
  },

  parseHTML() {
    return [
      {
        tag: 'div[data-math-block]',
      },
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    const latex = node.attrs['latex'] as string;

    return [
      'div',
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
        'data-math-block': '',
        'data-latex': latex,
        class: 'math-block',
        contenteditable: 'false',
      }),
      ['div', { class: 'math-rendered' }],
    ];
  },

  addNodeView() {
    return ({ node, HTMLAttributes }) => {
      const dom = document.createElement('div');
      Object.entries(
        mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
          'data-math-block': '',
          'data-latex': node.attrs['latex'],
          class: 'math-block',
          contenteditable: 'false',
        })
      ).forEach(([key, value]) => {
        if (value !== undefined && value !== null) {
          dom.setAttribute(key, String(value));
        }
      });

      dom.innerHTML = renderLatex(node.attrs['latex'] as string, true);

      return {
        dom,
        update: (updatedNode) => {
          if (updatedNode.type.name !== this.name) return false;
          dom.innerHTML = renderLatex(updatedNode.attrs['latex'] as string, true);
          dom.setAttribute('data-latex', updatedNode.attrs['latex'] as string);
          return true;
        },
      };
    };
  },

  addCommands() {
    return {
      setMathBlock:
        (latex: string) =>
        ({ commands }) => {
          return commands.insertContent({
            type: this.name,
            attrs: { latex },
          });
        },
    };
  },
});
