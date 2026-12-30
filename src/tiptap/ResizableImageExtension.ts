/**
 * Resizable Image extension for Tiptap.
 *
 * Extends the default Image extension with:
 * - Resize handles (corners and edges)
 * - Aspect ratio preservation (optional, default on)
 * - Width/height stored in attributes
 * - Float / text-wrap (left | right | none) so prose wraps around the image
 */

import { Node, mergeAttributes } from '@tiptap/core';
import { NodeSelection } from '@tiptap/pm/state';
import './ResizableImageExtension.css';

/** Float / text-wrap mode. `null` = block image (no wrap), the default. */
export type ImageFloat = 'left' | 'right' | null;

export interface ResizableImageOptions {
  inline: boolean;
  allowBase64: boolean;
  HTMLAttributes: Record<string, unknown>;
}

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    resizableImage: {
      setImage: (options: {
        src: string;
        alt?: string;
        title?: string;
        width?: number;
        height?: number;
      }) => ReturnType;
      /** Set float/text-wrap on the currently selected image. */
      setImageFloat: (float: ImageFloat) => ReturnType;
      /**
       * Swap the source of the currently selected image in place — preserves its
       * position (incl. gallery membership) + float, and resets the explicit
       * width/height so the new image takes its natural size. With `of`, the
       * image that has this source, whatever is selected by now.
       */
      replaceSelectedImage: (options: { src: string; alt?: string; of?: string; at?: number }) => ReturnType;
      /** Delete the selected image (removes the whole gallery if it was the last). */
      removeSelectedImage: () => ReturnType;
    };
  }
}

export const ResizableImage = Node.create<ResizableImageOptions>({
  name: 'image',
  group: 'block',
  draggable: true,
  atom: true,

  addOptions() {
    return {
      inline: false,
      allowBase64: true,
      HTMLAttributes: {
        class: 'tiptap-image',
      },
    };
  },

  addAttributes() {
    return {
      src: {
        default: null,
      },
      alt: {
        default: null,
      },
      title: {
        default: null,
      },
      width: {
        default: null,
      },
      height: {
        default: null,
      },
      float: {
        default: null,
        parseHTML: (el: HTMLElement) => {
          const v = el.getAttribute('data-float');
          return v === 'left' || v === 'right' ? v : null;
        },
        renderHTML: (attrs) => (attrs['float'] ? { 'data-float': String(attrs['float']) } : {}),
      },
    };
  },

  parseHTML() {
    return [
      {
        tag: 'img[src]',
      },
    ];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      'img',
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes),
    ];
  },

  addNodeView() {
    return ({ node, getPos, editor }) => {
      const container = document.createElement('div');
      container.classList.add('resizable-image-container');

      const img = document.createElement('img');
      // A node reconstructed from JSON (collab seeding, a restored version)
      // can carry a null/empty src — ProseMirror attrs default permissively.
      // Assigning that directly coerces to the literal string "null"/"undefined"
      // (a broken request + a broken image). Render a labeled placeholder
      // instead; never write a bogus src (JP-428).
      const applySrc = (src: unknown) => {
        if (typeof src === 'string' && src !== '') {
          img.src = src;
          img.classList.remove('tiptap-image--missing');
          if (img.alt === 'Image unavailable') img.alt = '';
        } else {
          img.removeAttribute('src');
          img.classList.add('tiptap-image--missing');
          if (!img.alt) img.alt = 'Image unavailable';
        }
      };
      applySrc(node.attrs['src']);
      if (node.attrs['alt']) img.alt = node.attrs['alt'] as string;
      if (node.attrs['title']) img.title = node.attrs['title'] as string;
      if (node.attrs['width']) img.style.width = `${node.attrs['width']}px`;
      if (node.attrs['height']) img.style.height = `${node.attrs['height']}px`;
      img.classList.add('tiptap-image');

      // Create resize handles
      const handles = ['nw', 'ne', 'sw', 'se', 'n', 's', 'e', 'w'];
      const handleElements: HTMLDivElement[] = [];

      handles.forEach((pos) => {
        const handle = document.createElement('div');
        handle.classList.add('resize-handle', `resize-handle-${pos}`);
        handle.dataset['handle'] = pos;
        handleElements.push(handle);
        container.appendChild(handle);
      });

      container.appendChild(img);

      // Apply the current float/text-wrap to the container (the block in flow,
      // so prose wraps around it). `data-float` drives the CSS.
      const applyFloat = (float: ImageFloat) => {
        if (float) container.setAttribute('data-float', float);
        else container.removeAttribute('data-float');
      };
      applyFloat(node.attrs['float'] as ImageFloat);

      const setFloat = (value: ImageFloat) => {
        if (typeof getPos !== 'function') return;
        const pos = getPos();
        if (typeof pos !== 'number') return;
        const cur = editor.state.doc.nodeAt(pos);
        if (!cur || cur.type.name !== 'image') return;
        editor.view.dispatch(editor.state.tr.setNodeMarkup(pos, undefined, { ...cur.attrs, float: value }));
      };

      // Float controls (Left / Inline / Right), shown only while selected.
      const controls = document.createElement('div');
      controls.className = 'image-float-controls';
      controls.contentEditable = 'false';
      controls.style.display = 'none';
      const FLOAT_OPTIONS: { value: ImageFloat; label: string; title: string }[] = [
        { value: 'left', label: 'Left', title: 'Float left — wrap text on the right' },
        { value: null, label: 'Inline', title: 'No wrap (block image)' },
        { value: 'right', label: 'Right', title: 'Float right — wrap text on the left' },
      ];
      const floatButtons = FLOAT_OPTIONS.map(({ value, label, title }) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = label;
        b.title = title;
        b.addEventListener('mousedown', (e) => e.preventDefault()); // keep selection
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          setFloat(value);
        });
        controls.appendChild(b);
        return { value, el: b };
      });
      const refreshActiveFloat = (float: ImageFloat) => {
        floatButtons.forEach(({ value, el }) => el.classList.toggle('is-active', value === float));
      };
      refreshActiveFloat(node.attrs['float'] as ImageFloat);

      // "Caption" — wrap the image in a figure with a caption (or unwrap). The
      // command is provided by the Figure extension; both are shared, so it's
      // always present at runtime.
      const captionBtn = document.createElement('button');
      captionBtn.type = 'button';
      captionBtn.className = 'image-controls-caption';
      captionBtn.textContent = 'Caption';
      captionBtn.title = 'Add or remove a caption (wraps the image in a figure)';
      captionBtn.addEventListener('mousedown', (e) => e.preventDefault());
      captionBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (typeof getPos !== 'function') return;
        const pos = getPos();
        if (typeof pos !== 'number') return;
        editor.chain().setNodeSelection(pos).toggleImageFigure().run();
      });
      controls.appendChild(captionBtn);

      container.appendChild(controls);

      // Whether this image is inside a gallery — there the float/caption controls
      // are suppressed (galleries own layout + reordering via arrows / context menu).
      const inGallery = (): boolean => {
        if (typeof getPos !== 'function') return false;
        const pos = getPos();
        if (typeof pos !== 'number') return false;
        return editor.state.doc.resolve(pos).parent.type.name === 'gallery';
      };

      // Selection visuals — driven by ProseMirror's NodeSelection (set on click,
      // via selectNode/deselectNode below) so Backspace/Delete + the context menu
      // act on the image node itself.
      const updateSelection = (selected: boolean) => {
        container.classList.toggle('selected', selected);
        handleElements.forEach((h) => {
          h.style.display = selected ? 'block' : 'none';
        });
        controls.style.display = selected && !inGallery() ? 'flex' : 'none';
      };

      // Initially hide handles
      handleElements.forEach((h) => {
        h.style.display = 'none';
      });

      // Click selects the image node (a real NodeSelection).
      container.addEventListener('click', (e) => {
        e.stopPropagation();
        if (typeof getPos !== 'function') return;
        const pos = getPos();
        if (typeof pos === 'number') editor.commands.setNodeSelection(pos);
      });

      // Resize logic
      let isResizing = false;
      let startX = 0;
      let startY = 0;
      let startWidth = 0;
      let startHeight = 0;
      let activeHandle = '';
      let aspectRatio = 1;

      const onMouseDown = (e: MouseEvent) => {
        const target = e.target as HTMLElement;
        if (!target.classList.contains('resize-handle')) return;

        e.preventDefault();
        e.stopPropagation();

        isResizing = true;
        activeHandle = target.dataset['handle'] ?? '';
        startX = e.clientX;
        startY = e.clientY;
        startWidth = img.offsetWidth;
        startHeight = img.offsetHeight;
        aspectRatio = startWidth / startHeight;

        document.addEventListener('mousemove', onMouseMove);
        document.addEventListener('mouseup', onMouseUp);
      };

      const onMouseMove = (e: MouseEvent) => {
        if (!isResizing) return;

        const dx = e.clientX - startX;
        const dy = e.clientY - startY;

        let newWidth = startWidth;
        let newHeight = startHeight;

        // Calculate new dimensions based on handle
        const preserveAspect = !e.shiftKey; // Hold shift to free resize

        switch (activeHandle) {
          case 'se':
            newWidth = Math.max(50, startWidth + dx);
            newHeight = preserveAspect
              ? newWidth / aspectRatio
              : Math.max(50, startHeight + dy);
            break;
          case 'sw':
            newWidth = Math.max(50, startWidth - dx);
            newHeight = preserveAspect
              ? newWidth / aspectRatio
              : Math.max(50, startHeight + dy);
            break;
          case 'ne':
            newWidth = Math.max(50, startWidth + dx);
            newHeight = preserveAspect
              ? newWidth / aspectRatio
              : Math.max(50, startHeight - dy);
            break;
          case 'nw':
            newWidth = Math.max(50, startWidth - dx);
            newHeight = preserveAspect
              ? newWidth / aspectRatio
              : Math.max(50, startHeight - dy);
            break;
          case 'e':
            newWidth = Math.max(50, startWidth + dx);
            if (preserveAspect) newHeight = newWidth / aspectRatio;
            break;
          case 'w':
            newWidth = Math.max(50, startWidth - dx);
            if (preserveAspect) newHeight = newWidth / aspectRatio;
            break;
          case 's':
            newHeight = Math.max(50, startHeight + dy);
            if (preserveAspect) newWidth = newHeight * aspectRatio;
            break;
          case 'n':
            newHeight = Math.max(50, startHeight - dy);
            if (preserveAspect) newWidth = newHeight * aspectRatio;
            break;
        }

        img.style.width = `${newWidth}px`;
        img.style.height = `${newHeight}px`;
      };

      const onMouseUp = () => {
        if (!isResizing) return;

        isResizing = false;
        document.removeEventListener('mousemove', onMouseMove);
        document.removeEventListener('mouseup', onMouseUp);

        // Update node attributes. Read the CURRENT attrs from the document, not
        // the stale closure `node` (captured at nodeView creation) — otherwise
        // this clobbers attrs set later, e.g. resetting `float` to its old value.
        const pos = getPos();
        if (typeof pos === 'number') {
          const newWidth = img.offsetWidth;
          const newHeight = img.offsetHeight;
          const cur = editor.state.doc.nodeAt(pos);
          if (cur) {
            editor.view.dispatch(
              editor.state.tr.setNodeMarkup(pos, undefined, {
                ...cur.attrs,
                width: newWidth,
                height: newHeight,
              })
            );
          }
        }
      };

      container.addEventListener('mousedown', onMouseDown);

      return {
        dom: container,
        selectNode: () => updateSelection(true),
        deselectNode: () => updateSelection(false),
        update: (updatedNode) => {
          if (updatedNode.type.name !== 'image') return false;

          applySrc(updatedNode.attrs['src']);
          if (updatedNode.attrs['alt']) img.alt = updatedNode.attrs['alt'] as string;
          if (updatedNode.attrs['title'])
            img.title = updatedNode.attrs['title'] as string;
          if (updatedNode.attrs['width'])
            img.style.width = `${updatedNode.attrs['width']}px`;
          if (updatedNode.attrs['height'])
            img.style.height = `${updatedNode.attrs['height']}px`;
          applyFloat(updatedNode.attrs['float'] as ImageFloat);
          refreshActiveFloat(updatedNode.attrs['float'] as ImageFloat);

          return true;
        },
      };
    };
  },

  addCommands() {
    return {
      setImage:
        (options) =>
        ({ commands }) => {
          return commands.insertContent({
            type: this.name,
            attrs: options,
          });
        },
      setImageFloat:
        (float) =>
        ({ state, dispatch }) => {
          // Operate on the image at the selection (a NodeSelection on the image,
          // or the block the caret sits in).
          const { from } = state.selection;
          const node = state.doc.nodeAt(from);
          if (!node || node.type.name !== this.name) return false;
          if (dispatch) dispatch(state.tr.setNodeMarkup(from, undefined, { ...node.attrs, float }));
          return true;
        },
      replaceSelectedImage:
        (options) =>
        ({ state, dispatch }) => {
          const { selection } = state;
          const isSelected = selection instanceof NodeSelection && selection.node.type.name === this.name;
          const { at: before = selection.from, of = isSelected ? (selection.node.attrs['src'] as string | null) : undefined } = options;
          // The file took a moment: another image can be selected by now, or none.
          // Of two copies of a picture it's the one nearest to where it was.
          let at = -1;
          state.doc.descendants((node, pos) => {
            if (node.type.name !== this.name || node.attrs['src'] !== of) return;
            if (at < 0 || Math.abs(pos - before) < Math.abs(at - before)) at = pos;
          });
          if (at < 0) return false;
          const { attrs } = state.doc.nodeAt(at)!;
          if (dispatch) {
            dispatch(
              state.tr.setNodeMarkup(at, undefined, {
                ...attrs,
                src: options.src,
                alt: options.alt ?? attrs['alt'] ?? null,
                // Drop the old dimensions so the replacement isn't squeezed into
                // the previous image's box; float/wrap is kept via the spread.
                width: null,
                height: null,
              }),
            );
          }
          return true;
        },
      removeSelectedImage:
        () =>
        ({ state, dispatch }) => {
          const sel = state.selection;
          if (!(sel instanceof NodeSelection) || sel.node.type.name !== this.name) return false;
          const { from } = sel;
          const $from = state.doc.resolve(from);
          // Last image in a gallery → remove the gallery (image+ can't be empty).
          if ($from.parent.type.name === 'gallery' && $from.parent.childCount === 1) {
            const galleryStart = $from.before($from.depth);
            if (dispatch) {
              dispatch(state.tr.delete(galleryStart, galleryStart + $from.parent.nodeSize).scrollIntoView());
            }
            return true;
          }
          if (dispatch) dispatch(state.tr.delete(from, from + sel.node.nodeSize).scrollIntoView());
          return true;
        },
    };
  },

  // Backspace/Delete on a selected image removes it (the broken-image case too);
  // returns false otherwise so normal deletion is unaffected.
  addKeyboardShortcuts() {
    return {
      Backspace: () => this.editor.commands.removeSelectedImage(),
      Delete: () => this.editor.commands.removeSelectedImage(),
    };
  },
});
