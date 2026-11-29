/**
 * A stand-in for `window.visualViewport`, which jsdom lacks, for testing layout
 * that follows an on-screen keyboard (DSK-206). `update()` changes the visible
 * box and fires `resize`, as a keyboard opening or closing would; wrap it in
 * React's `act()`.
 */
export class FakeVisualViewport extends EventTarget {
  offsetLeft = 0;
  offsetTop = 0;
  width = window.innerWidth;
  height = window.innerHeight;
  scale = 1;

  update(next: Partial<Pick<FakeVisualViewport, 'offsetLeft' | 'offsetTop' | 'width' | 'height'>>): void {
    Object.assign(this, next);
    this.dispatchEvent(new Event('resize'));
  }
}

export function installFakeVisualViewport(): FakeVisualViewport {
  const vv = new FakeVisualViewport();
  Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true, writable: true });
  return vv;
}

export function removeFakeVisualViewport(): void {
  Reflect.deleteProperty(window, 'visualViewport');
}
