/**
 * The top of the Storage page (DSK-310): what the cloud workspace and this
 * device hold, what uses the space, and whether the browser keeps this
 * device's data.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { RelayUsage } from '../../api/relayClient';
import type { DeviceStorage } from '../../storage/deviceStorage';
import { formatStorageSize } from '../../utils/byteSize';
import {
  ASK_SETTLE_MS,
  DeviceStorageSection,
  KeptOnThisDevice,
  WorkspaceStorage,
  usedOf,
} from './StorageOverview';

const MB = 1024 * 1024;
const FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64; rv:160.0) Gecko/20100101 Firefox/160.0';
const CHROME = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36';

function usage(overrides: Partial<RelayUsage> = {}): RelayUsage {
  return {
    storageBytes: 60 * MB,
    storageQuota: 1024 * MB,
    docBytes: 40 * MB,
    blobBytes: 15 * MB,
    configBytes: 5 * MB,
    maxDocBytes: 25 * MB,
    activeEditors: 1,
    editorLimit: null,
    ...overrides,
  };
}

function device(overrides: Partial<DeviceStorage> = {}): DeviceStorage {
  return {
    allowance: 2048 * MB,
    localBytes: 3 * MB,
    imageBytes: 7 * MB,
    imageCount: 4,
    otherBytes: 20 * MB,
    total: 30 * MB,
    ...overrides,
  };
}

/** The value a part's row shows, by its label. */
function part(section: HTMLElement, label: string | RegExp): string {
  const term = within(section).getByText(label, { selector: 'dt' });
  return term.parentElement!.querySelector('dd')!.textContent!;
}

/** `navigator.storage` and the user agent as the test says; `undefined` takes the API away. */
function storageApi(api: Partial<StorageManager> | undefined, userAgent = CHROME) {
  vi.stubGlobal('navigator', { ...globalThis.navigator, userAgent, storage: api });
}

/** Let promise callbacks and React's re-render run. */
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  delete (window as unknown as Record<string, unknown>)['__TAURI_INTERNALS__'];
});

describe('the cloud workspace (DSK-310)', () => {
  it('states used of its allowance, what uses it, and the size a document can reach', () => {
    render(<WorkspaceStorage workspace={{ usage: usage() }} />);
    const section = screen.getByRole('region', { name: 'Cloud workspace' });

    expect(within(section).getByText(usedOf(60 * MB, 1024 * MB))).toBeTruthy();
    expect(part(section, 'Documents')).toBe(formatStorageSize(40 * MB));
    expect(part(section, /^Files/)).toBe(formatStorageSize(15 * MB));
    expect(part(section, /^Configuration/)).toBe(formatStorageSize(5 * MB));
    expect(within(section).getByText(`Each document can be up to ${formatStorageSize(25 * MB)}.`)).toBeTruthy();
  });

  it('shows no parts that fail to add up to the total', () => {
    render(<WorkspaceStorage workspace={{ usage: usage({ configBytes: 9 * MB }) }} />);
    const section = screen.getByRole('region', { name: 'Cloud workspace' });
    expect(within(section).queryByText('Documents')).toBeNull();
    expect(within(section).getByText(usedOf(60 * MB, 1024 * MB))).toBeTruthy();
  });

  it('says it is calculating while the read is out, and says so when the read failed', () => {
    const { rerender } = render(<WorkspaceStorage workspace={{ usage: null }} />);
    expect(screen.getByText('Calculating…')).toBeTruthy();

    rerender(<WorkspaceStorage workspace={{ usage: null, failed: true }} />);
    expect(screen.queryByText('Calculating…')).toBeNull();
    expect(screen.getByText("Couldn't be read just now.")).toBeTruthy();
  });

  it('states only what is used when there is no allowance', () => {
    render(<WorkspaceStorage workspace={{ usage: usage({ storageQuota: null }) }} />);
    expect(screen.getByText(`${formatStorageSize(60 * MB)} used`)).toBeTruthy();
  });
});

describe('this device (DSK-310)', () => {
  it('states what it keeps, in three parts that make up the total', () => {
    storageApi(undefined);
    render(<DeviceStorageSection device={device()} />);
    const section = screen.getByRole('region', { name: 'This device' });

    expect(within(section).getByText(usedOf(30 * MB, null))).toBeTruthy();
    expect(part(section, /^Documents, Trash and settings/)).toBe(formatStorageSize(3 * MB));
    expect(part(section, /^Files \(4\)/)).toBe(formatStorageSize(7 * MB));
    expect(part(section, 'Offline copies, sync data and app files')).toBe(formatStorageSize(20 * MB));
  });

  it('says what the first two parts hold beyond their names', () => {
    storageApi(undefined);
    render(<DeviceStorageSection device={device()} />);
    expect(screen.getByText('Personal documents, and copies of workspace documents opened here')).toBeTruthy();
    expect(
      screen.getByText('Images and attachments, including workspace files kept for offline use, and icons you uploaded'),
    ).toBeTruthy();
  });

  it("names the browser's allowance as an allowance, not free disk space", () => {
    storageApi(undefined);
    render(<DeviceStorageSection device={device()} />);
    expect(
      screen.getByText(
        `The browser lets DocuShark use up to ${formatStorageSize(2048 * MB)} here. That is its allowance, not your free disk space.`,
      ),
    ).toBeTruthy();
  });

  it('draws a bar only once the allowance is half used', () => {
    storageApi(undefined);
    const bar = (total: number) => {
      const { container, unmount } = render(<DeviceStorageSection device={device({ total, allowance: 1000 })} />);
      const fill = container.querySelector<HTMLElement>('.storage-overview__meter-fill');
      const width = fill?.style.width ?? null;
      unmount();
      return width;
    };
    expect(bar(10)).toBeNull();
    expect(bar(494)).toBeNull(); // 49%
    expect(bar(500)).toBe('50%');
    expect(bar(732)).toBe('73%');
  });

  it('says it is calculating until it is measured', () => {
    storageApi(undefined);
    render(<DeviceStorageSection device={null} />);
    expect(screen.getByText('Calculating…')).toBeTruthy();
  });

  it("in the desktop app, asks nothing about keeping, which is the browser's", async () => {
    (window as unknown as Record<string, unknown>)['__TAURI_INTERNALS__'] = {};
    const persisted = vi.fn(async () => false);
    storageApi({ persisted });
    // The measure states no allowance there (deviceStorage.test.ts).
    render(<DeviceStorageSection device={device({ allowance: null })} />);

    await settle();
    expect(screen.queryByText(/allowance/)).toBeNull();
    expect(screen.queryByText(/may clear/)).toBeNull();
    expect(persisted).not.toHaveBeenCalled();
    expect(screen.getByText(usedOf(30 * MB, null))).toBeTruthy();
  });
});

describe('whether the browser keeps it (DSK-310)', () => {
  it('says it is kept when the browser has agreed', async () => {
    storageApi({ persisted: async () => true, persist: async () => true });
    render(<KeptOnThisDevice />);
    expect(await screen.findByText(/Kept on this device/)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('explains what may be lost, asks again on request, and moves focus to the answer as the button goes', async () => {
    const persist = vi.fn(async () => true);
    storageApi({ persisted: async () => false, persist });
    render(<KeptOnThisDevice />);

    expect(await screen.findByText(/The browser may clear what DocuShark keeps on this device/)).toBeTruthy();
    const status = screen.getByRole('status');
    expect(status.textContent).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'Ask the browser to keep it' }));
    await settle();

    expect(persist).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button')).toBeNull();
    // The same live region, announced as it changes, now holding the answer.
    expect(screen.getByRole('status')).toBe(status);
    expect(status.textContent).toMatch(/Kept on this device/);
    expect(document.activeElement).toBe(status);
  });

  it('says when the browser said no, in the status region, and offers to ask again', async () => {
    storageApi({ persisted: async () => false, persist: async () => false });
    render(<KeptOnThisDevice />);

    fireEvent.click(await screen.findByRole('button', { name: 'Ask the browser to keep it' }));
    await settle();
    expect(screen.getByRole('status').textContent).toMatch(/^The browser said no for now/);
    expect(screen.getByRole('button', { name: 'Ask the browser to keep it' })).toBeTruthy();
  });

  it("in Firefox, which asks the person, points to the site's permission rather than to installing the app", async () => {
    storageApi({ persisted: async () => false, persist: async () => false }, FIREFOX);
    render(<KeptOnThisDevice />);

    fireEvent.click(await screen.findByRole('button', { name: 'Ask the browser to keep it' }));
    await settle();
    const answer = screen.getByRole('status').textContent ?? '';
    expect(answer).toMatch(/Store data in persistent storage/);
    expect(answer).not.toMatch(/Installing DocuShark/);
  });

  it('treats a failed request as a no', async () => {
    storageApi({
      persisted: async () => false,
      persist: async () => {
        throw new Error('blocked');
      },
    });
    render(<KeptOnThisDevice />);

    fireEvent.click(await screen.findByRole('button', { name: 'Ask the browser to keep it' }));
    await settle();
    expect(screen.getByRole('status').textContent).toMatch(/^The browser said no for now/);
  });

  it('offers the button again if the browser never answers (a prompt dismissed unanswered)', async () => {
    storageApi({ persisted: async () => false, persist: () => new Promise<boolean>(() => undefined) });
    render(<KeptOnThisDevice />);
    const button = await screen.findByRole('button', { name: 'Ask the browser to keep it' });

    vi.useFakeTimers();
    fireEvent.click(button);
    // aria-disabled, so it keeps focus: a disabled button drops it to the page.
    const asking = screen.getByRole('button', { name: 'Asking…' });
    expect(asking.getAttribute('aria-disabled')).toBe('true');
    expect(asking.hasAttribute('disabled')).toBe(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ASK_SETTLE_MS);
    });
    expect(screen.getByRole('button', { name: 'Ask the browser to keep it' }).getAttribute('aria-disabled')).toBe('false');
  });

  it('asks once while asking, and keeps focus on the button through a refusal', async () => {
    const persist = vi.fn(async () => false);
    storageApi({ persisted: async () => false, persist });
    render(<KeptOnThisDevice />);
    const button = await screen.findByRole('button', { name: 'Ask the browser to keep it' });
    button.focus();

    fireEvent.click(button);
    fireEvent.click(button);
    await settle();
    expect(persist).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(button);
  });

  it('announces a second refusal too: the answer is cleared while asking again', async () => {
    let answer!: (granted: boolean) => void;
    storageApi({
      persisted: async () => false,
      persist: () =>
        new Promise<boolean>((resolve) => {
          answer = resolve;
        }),
    });
    render(<KeptOnThisDevice />);
    const button = await screen.findByRole('button', { name: 'Ask the browser to keep it' });
    const status = screen.getByRole('status');

    fireEvent.click(button);
    await act(async () => answer(false));
    expect(status.textContent).toMatch(/^The browser said no for now/);

    fireEvent.click(button);
    await settle();
    expect(status.textContent).toBe('');
    await act(async () => answer(false));
    expect(status.textContent).toMatch(/^The browser said no for now/);
  });

  it('says nothing where the browser cannot tell', async () => {
    storageApi(undefined);
    const { container } = render(<KeptOnThisDevice />);
    await settle();
    expect(container.textContent).toBe('');
  });

  it('says nothing when the browser fails to answer', async () => {
    storageApi({
      persisted: async () => {
        throw new Error('denied');
      },
    });
    const { container } = render(<KeptOnThisDevice />);
    await settle();
    expect(container.textContent).toBe('');
  });
});
