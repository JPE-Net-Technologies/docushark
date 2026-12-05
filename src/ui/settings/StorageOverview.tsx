/**
 * The top of the Storage page (DSK-310): what the cloud workspace and this
 * device hold, what uses the space, and whether the browser keeps this
 * device's data. The tools for the images and icons kept here sit below it.
 */

import { useCallback, useEffect, useState } from 'react';
import type { RelayUsage } from '../../api/relayClient';
import type { DeviceStorage } from '../../storage/deviceStorage';
import { isTauri } from '../../tauri/commands';
import { resolveShares } from '../home/storageShares';
import { formatStorageSize, storagePercent } from '../../utils/byteSize';

/** "X of Y used", or "X used" when there's no allowance to state. */
export function usedOf(used: number, allowance: number | null): string {
  return allowance !== null && allowance > 0
    ? `${formatStorageSize(used)} of ${formatStorageSize(allowance)} used`
    : `${formatStorageSize(used)} used`;
}

function Meter({ percent }: { percent: number }) {
  return (
    <div className="storage-overview__meter" aria-hidden="true">
      <div className="storage-overview__meter-fill" style={{ width: `${percent}%` }} />
    </div>
  );
}

function Part({ label, hint, bytes }: { label: string; hint?: string; bytes: number }) {
  return (
    <div className="storage-overview__part">
      <dt>
        {label}
        {hint && <span className="storage-overview__hint">{hint}</span>}
      </dt>
      <dd>{formatStorageSize(bytes)}</dd>
    </div>
  );
}

/** The signed-in workspace's storage, as the Documents home read it. */
export interface WorkspaceUsage {
  /** The relay's report; null while it's being read, or when it couldn't be. */
  usage: RelayUsage | null;
  /** The read failed: say so, rather than calculating for ever. */
  failed?: boolean;
}

/** The cloud workspace: used of its allowance, and what uses it. */
export function WorkspaceStorage({ workspace }: { workspace: WorkspaceUsage }) {
  const { usage } = workspace;
  const shares = resolveShares(usage);
  const percent = usage ? storagePercent(usage.storageBytes, usage.storageQuota) : null;
  return (
    <section className="storage-overview__section" aria-labelledby="storage-overview-workspace">
      <h4 id="storage-overview-workspace" className="storage-overview__title">
        Cloud workspace
      </h4>
      {usage === null ? (
        <p className="storage-overview__muted">
          {workspace.failed ? "Couldn't be read just now. It needs a connection to the workspace." : 'Calculating…'}
        </p>
      ) : (
        <>
          <p className="storage-overview__total">{usedOf(usage.storageBytes, usage.storageQuota)}</p>
          {percent !== null && <Meter percent={percent} />}
          {shares && (
            <dl className="storage-overview__parts">
              <Part label="Documents" bytes={shares.docBytes} />
              <Part label="Files" hint="Images and attachments" bytes={shares.blobBytes} />
              <Part label="Configuration" hint="Your synced style profiles" bytes={shares.configBytes} />
            </dl>
          )}
          {typeof usage.maxDocBytes === 'number' && usage.maxDocBytes > 0 && (
            <p className="storage-overview__muted">
              Each document can be up to {formatStorageSize(usage.maxDocBytes)}.
            </p>
          )}
        </>
      )}
    </section>
  );
}

/**
 * This device: what DocuShark keeps here, by kind, and whether the browser
 * keeps it. `device` is null while it's being measured. The allowance and the
 * keeping are the browser's; the desktop app has neither to report.
 */
export function DeviceStorageSection({ device }: { device: DeviceStorage | null }) {
  const inBrowser = !isTauri();
  const allowance = inBrowser ? (device?.allowance ?? null) : null;
  const percent = device ? storagePercent(device.total, allowance) : null;
  return (
    <section className="storage-overview__section" aria-labelledby="storage-overview-device">
      <h4 id="storage-overview-device" className="storage-overview__title">
        This device
      </h4>
      {device === null ? (
        <p className="storage-overview__muted">Calculating…</p>
      ) : (
        <>
          <p className="storage-overview__total">{usedOf(device.total, null)}</p>
          {/* The allowance is usually a large share of the disk, so a bar
              only says something once it's half used. */}
          {percent !== null && percent >= 50 && <Meter percent={percent} />}
          <dl className="storage-overview__parts">
            <Part label="Personal documents, Trash and settings" bytes={device.localBytes} />
            {/* As the Images tab counts them: the built-in icons come with the app
                and take no space here. */}
            <Part
              label={`Images (${device.imageCount})`}
              hint="Including icons you uploaded"
              bytes={device.imageBytes}
            />
            <Part label="Offline copies, sync data and app files" bytes={device.otherBytes} />
          </dl>
          {allowance !== null && (
            <p className="storage-overview__muted">
              The browser lets DocuShark use up to {formatStorageSize(allowance)} here. That is its
              allowance, not your free disk space.
            </p>
          )}
        </>
      )}
      {inBrowser && <KeptOnThisDevice />}
    </section>
  );
}

type Kept = 'unknown' | 'kept' | 'not-kept';

/**
 * Whether the browser keeps DocuShark's data on this device, with a way to ask
 * again (DSK-310). The app asks once at start-up, but the answer wasn't shown
 * anywhere, and a browser that hasn't agreed may clear the data under storage
 * pressure, or, in Safari, after a while without use.
 */
export function KeptOnThisDevice() {
  const storage = typeof navigator !== 'undefined' ? navigator.storage : undefined;
  const [kept, setKept] = useState<Kept>('unknown');
  const [asking, setAsking] = useState(false);
  const [refused, setRefused] = useState(false);

  useEffect(() => {
    if (typeof storage?.persisted !== 'function') return;
    let cancelled = false;
    storage
      .persisted()
      .then((persisted) => {
        if (!cancelled) setKept(persisted ? 'kept' : 'not-kept');
      })
      .catch(() => {
        /* unknown: say nothing */
      });
    return () => {
      cancelled = true;
    };
  }, [storage]);

  const ask = useCallback(async () => {
    if (typeof storage?.persist !== 'function') return;
    setAsking(true);
    try {
      const granted = await storage.persist();
      setKept(granted ? 'kept' : 'not-kept');
      setRefused(!granted);
    } catch {
      setRefused(true);
    } finally {
      setAsking(false);
    }
  }, [storage]);

  if (kept === 'unknown') return null;
  if (kept === 'kept') {
    return (
      <p className="storage-overview__kept" role="status">
        Kept on this device: the browser won't clear it to make room.
      </p>
    );
  }
  return (
    <div className="storage-overview__not-kept">
      <p>
        The browser may clear what DocuShark keeps on this device when space runs low, or after a while
        without use. Workspace documents stay in the cloud; personal documents, and edits not yet synced,
        would be lost.
      </p>
      {typeof storage?.persist === 'function' && (
        <button className="storage-btn" onClick={() => void ask()} disabled={asking}>
          {asking ? 'Asking…' : 'Ask the browser to keep it'}
        </button>
      )}
      {refused && (
        <p className="storage-overview__muted" role="status">
          The browser said no for now. Installing DocuShark as an app, or using it more often, usually
          changes that.
        </p>
      )}
    </div>
  );
}
