/**
 * The top of the Storage page (DSK-310): what the cloud workspace and this
 * device hold, what uses the space, and whether the browser keeps this
 * device's data.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { RelayUsage } from '../../api/relayClient';
import type { DeviceStorage } from '../../storage/deviceStorage';
import { formatStorageSize } from '../../utils/byteSize';
import { DeviceStorageSection, KeptOnThisDevice, WorkspaceStorage, usedOf } from './StorageOverview';

const MB = 1024 * 1024;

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

/** `navigator.storage` as the test says; `undefined` takes it away. */
function storageApi(api: Partial<StorageManager> | undefined) {
  vi.stubGlobal('navigator', { ...globalThis.navigator, storage: api });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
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
    expect(screen.getByText(/Couldn't be read just now/)).toBeTruthy();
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
    expect(part(section, 'Personal documents, Trash and settings')).toBe(formatStorageSize(3 * MB));
    expect(part(section, /^Images \(4\)/)).toBe(formatStorageSize(7 * MB));
    expect(part(section, 'Offline copies, sync data and app files')).toBe(formatStorageSize(20 * MB));
  });

  it("names the browser's allowance as an allowance, not free disk space", () => {
    storageApi(undefined);
    render(<DeviceStorageSection device={device()} />);
    expect(
      screen.getByText(/The browser lets DocuShark use up to .* here\. That is its allowance, not your free disk space\./),
    ).toBeTruthy();
    expect(screen.getByText(new RegExp(formatStorageSize(2048 * MB)))).toBeTruthy();
  });

  it('draws a bar only once the allowance is half used', () => {
    storageApi(undefined);
    const { container, rerender } = render(<DeviceStorageSection device={device()} />);
    expect(container.querySelector('.storage-overview__meter')).toBeNull();

    rerender(<DeviceStorageSection device={device({ total: 1500 * MB })} />);
    const fill = container.querySelector<HTMLElement>('.storage-overview__meter-fill');
    expect(fill?.style.width).toBe('73%');
  });

  it('says it is calculating until it is measured', () => {
    storageApi(undefined);
    render(<DeviceStorageSection device={null} />);
    expect(screen.getByText('Calculating…')).toBeTruthy();
  });

  it("states no allowance and no keeping in the desktop app, which has neither", async () => {
    (window as unknown as Record<string, unknown>)['__TAURI_INTERNALS__'] = {};
    const persisted = vi.fn(async () => false);
    storageApi({ persisted });
    render(<DeviceStorageSection device={device()} />);

    await Promise.resolve();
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

  it('explains what may be lost, and asks again on request', async () => {
    const persist = vi.fn(async () => true);
    storageApi({ persisted: async () => false, persist });
    render(<KeptOnThisDevice />);

    expect(await screen.findByText(/The browser may clear what DocuShark keeps on this device/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Ask the browser to keep it' }));
    expect(await screen.findByText(/Kept on this device/)).toBeTruthy();
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it('says when the browser said no, and offers to ask again', async () => {
    storageApi({ persisted: async () => false, persist: async () => false });
    render(<KeptOnThisDevice />);

    fireEvent.click(await screen.findByRole('button', { name: 'Ask the browser to keep it' }));
    expect(await screen.findByText(/The browser said no for now/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Ask the browser to keep it' })).toBeTruthy();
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
    expect(await screen.findByText(/The browser said no for now/)).toBeTruthy();
  });

  it('says nothing where the browser cannot tell', async () => {
    storageApi(undefined);
    const { container } = render(<KeptOnThisDevice />);
    await Promise.resolve();
    expect(container.textContent).toBe('');
  });

  it('says nothing when the browser fails to answer', async () => {
    storageApi({
      persisted: async () => {
        throw new Error('denied');
      },
    });
    const { container } = render(<KeptOnThisDevice />);
    await Promise.resolve();
    await Promise.resolve();
    expect(container.textContent).toBe('');
  });
});
