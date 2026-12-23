/**
 * Other people's carets in the writing, in the editor people actually open:
 * a real shared document and the awareness messages another browser would send.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { absolutePositionToRelativePosition, ySyncPluginKey } from 'y-prosemirror';
import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness';
import { Doc, XmlElement, XmlText } from 'yjs';
import { CollaborativeProseEditor } from './CollaborativeProseEditor';

const ANA = { id: 'u-ana', name: 'Ana Duarte', color: '#1d5fd1', cursor: { x: 4, y: 9 }, selection: ['s-1'] };
const BEN = { id: 'u-ben', name: 'Unknown user', color: '#51607a' };

const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 40)));

/** The writing open in Ana's browser, with Ben's caret in it. */
async function open() {
  const ydoc = new Doc();
  const paragraph = new XmlElement('paragraph');
  paragraph.insert(0, [new XmlText('Hello world')]);
  ydoc.getXmlFragment('prose:p-1').insert(0, [paragraph]);
  const awareness = new Awareness(ydoc);
  awareness.setLocalStateField('user', ANA);
  const [on, off] = [vi.spyOn(awareness, 'on'), vi.spyOn(awareness, 'off')];
  const changes = (spy: typeof on) => () => spy.mock.calls.filter(([event]) => event === 'change').map(([, call]) => call);
  let editor: Editor | null = null;
  const view = render(
    <CollaborativeProseEditor
      ydoc={ydoc}
      field="prose:p-1"
      pageId="p-1"
      awareness={awareness}
      user={{ name: 'You', color: '#4a90d9' }}
      onEditorReady={(ready) => (editor = ready ?? editor)}
    />,
  );
  await settle();

  const ben = new Awareness(new Doc());
  const sync = ySyncPluginKey.getState(editor!.state);
  const at = absolutePositionToRelativePosition(3, sync.type, sync.binding.mapping);
  ben.setLocalState({ user: BEN, cursor: { anchor: at, head: at } });
  const benSays = async (user: typeof BEN) => {
    ben.setLocalStateField('user', user);
    applyAwarenessUpdate(awareness, encodeAwarenessUpdate(ben, [ben.clientID]), 'wire');
    await settle();
  };
  await benSays(BEN);
  const caret = () => view.container.querySelector<HTMLElement>('.collaboration-cursor__caret');
  return { awareness, view, caret, benSays, heard: { on: changes(on), off: changes(off) } };
}

afterEach(cleanup);

describe('carets in the writing', () => {
  it('leave who you are alone when the editor opens', async () => {
    const { awareness } = await open();
    expect(awareness.getLocalState()?.['user']).toEqual(ANA);
  });

  it('show another person by name and colour, and a name that arrives after the caret', async () => {
    const { caret, benSays } = await open();
    const drawn = caret()!;
    expect(drawn.textContent).toBe('Unknown user');
    expect(drawn.style.getPropertyValue('--person-color')).toBe('#51607a');

    await benSays({ ...BEN, name: 'Ben Okafor', color: '#b4460f' });
    // The same caret: the editor keeps it while it stays in its paragraph.
    expect(caret()).toBe(drawn);
    expect(drawn.textContent).toBe('Ben Okafor');
    expect(drawn.style.getPropertyValue('--person-color')).toBe('#b4460f');
  });

  it('stop listening when the editor closes', async () => {
    const { heard, view } = await open();
    expect(heard.on()).not.toHaveLength(0);
    view.unmount();
    await settle();
    expect(heard.off()).toEqual(expect.arrayContaining(heard.on()));
  });
});
