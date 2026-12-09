import { describe, it, expect, vi } from 'vitest';
import { Doc as YDoc, XmlElement, XmlText, encodeStateAsUpdate, applyUpdate } from 'yjs';

const getYdoc = vi.hoisted(() => vi.fn<(docId: string) => Promise<Uint8Array | null>>());
vi.mock('../store/relayDocumentStore', () => ({ getDocProvider: () => ({ getYdoc }) }));

import { mergeRelayYdoc, stripSidecarHeader } from './prefetchYdoc';

/** Frame a lib0-v1 update the way `relay/src/sync/binary.rs::encode_snapshot`
 * does: `b"DSKY" | format_version:u32 LE | server_version:u64 LE | update`. */
function frameSidecar(update: Uint8Array, formatVersion = 1, serverVersion = 7): Uint8Array {
  const header = new Uint8Array(16);
  header.set([0x44, 0x53, 0x4b, 0x59], 0); // "DSKY"
  new DataView(header.buffer).setUint32(4, formatVersion, true);
  new DataView(header.buffer).setBigUint64(8, BigInt(serverVersion), true);
  const out = new Uint8Array(header.length + update.length);
  out.set(header, 0);
  out.set(update, header.length);
  return out;
}

describe('stripSidecarHeader', () => {
  it('strips the 16-byte DSKY header, yielding an applyUpdate-able payload', () => {
    // Author a doc, encode it, frame it exactly like the relay, then strip.
    const src = new YDoc();
    src.getMap('shapes:p1').set('s1', 'rect');
    const update = encodeStateAsUpdate(src);

    const framed = frameSidecar(update);
    const payload = stripSidecarHeader(framed);
    expect(payload).not.toBeNull();

    // The payload must reconstruct the original CRDT content — this is exactly
    // what prefetchYdoc applies into the local room.
    const dst = new YDoc();
    applyUpdate(dst, payload!);
    expect(dst.getMap('shapes:p1').get('s1')).toBe('rect');
  });

  it('rejects a buffer with the wrong magic', () => {
    const framed = frameSidecar(new Uint8Array([1, 2, 3, 4]));
    framed[0] = 0x58; // 'X'
    expect(stripSidecarHeader(framed)).toBeNull();
  });

  it('rejects a buffer too short to contain a header + payload', () => {
    expect(stripSidecarHeader(new Uint8Array(16))).toBeNull(); // header only, no payload
    expect(stripSidecarHeader(new Uint8Array([0x44, 0x53, 0x4b, 0x59]))).toBeNull();
    expect(stripSidecarHeader(new Uint8Array(0))).toBeNull();
  });

  it('rejects an unknown format version (mirrors decode_header, JP-326)', () => {
    // A future relay format bump must fail loudly here — returning the payload
    // would feed bytes of an unknown layout straight into applyUpdate.
    const src = new YDoc();
    src.getMap('shapes:p1').set('s1', 'rect');
    const framed = frameSidecar(encodeStateAsUpdate(src), 2);
    expect(stripSidecarHeader(framed)).toBeNull();
  });
});

describe('mergeRelayYdoc (DSK-318)', () => {
  const page = (doc: YDoc) => doc.getXmlFragment('prose:r1');
  function write(doc: YDoc, ...texts: string[]) {
    const blocks = texts.map((text) => {
      const block = new XmlElement('paragraph');
      block.push([new XmlText(text)]);
      return block;
    });
    page(doc).push(blocks);
  }
  const docOf = (clientID: number) => Object.assign(new YDoc(), { clientID });

  it.each([1, 9])("keeps the relay's copy of a page that merges into a double, where others type (client %i)", async (clientID) => {
    const [mine, relay] = [docOf(clientID), docOf(5)];
    for (const doc of [mine, relay]) write(doc, 'One', 'Two');
    getYdoc.mockImplementation(async () => frameSidecar(encodeStateAsUpdate(relay)));
    await mergeRelayYdoc('plan', mine);
    expect(page(mine).toString()).toBe('<paragraph>One</paragraph><paragraph>Two</paragraph>');

    const first = page(relay).get(0) as XmlElement;
    (first.get(0) as XmlText).insert(3, ', typed meanwhile');
    applyUpdate(mine, encodeStateAsUpdate(relay));
    expect(page(mine).toString()).toBe('<paragraph>One, typed meanwhile</paragraph><paragraph>Two</paragraph>');
  });

  it('leaves a page alone that says the same thing twice on the relay', async () => {
    const [mine, relay] = [docOf(1), docOf(5)];
    write(relay, 'One', 'Two', 'One', 'Two');
    getYdoc.mockImplementation(async () => frameSidecar(encodeStateAsUpdate(relay)));
    await mergeRelayYdoc('plan', mine);
    expect(page(mine).length).toBe(4);
  });

  it('changes nothing when the relay is out of reach', async () => {
    const mine = docOf(1);
    write(mine, 'One');
    getYdoc.mockRejectedValue(new TypeError('Failed to fetch'));
    await mergeRelayYdoc('plan', mine);
    expect(page(mine).length).toBe(1);
  });
});
