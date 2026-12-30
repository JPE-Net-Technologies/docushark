/**
 * CloudConnectPanel — the sign-in state machine (JP-455).
 *
 * This component owns `phase`, drives the device-code flow, and decides when
 * the surrounding modal may be dismissed. Until this file it had **no test at
 * all**, which is how the two defects here shipped:
 *
 *  - the in-flight grant was destroyed by the panel's unmount cleanup, so an
 *    interrupted sign-in stranded an already-authorized device; and
 *  - the backdrop-dismiss guard covered only the polling window, leaving the
 *    WS connect dismissable — exactly when the panel still looks unfinished and
 *    a click-out looks reasonable to the user.
 *
 * The mocks follow the `vi.hoisted` + per-module `vi.mock` shape already used
 * by `src/api/restoreCloudSession.test.ts`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react';
import { CloudAuthError } from '../../api/cloudAuth';
import { CloudConnectPanel } from './CloudConnectPanel';

const h = vi.hoisted(() => ({
  connState: {
    status: 'disconnected' as string,
    user: null as { id: string; username: string; role?: string } | null,
    host: null as { url: string } | null,
    workspaceFull: null as 'connections' | 'editors' | null,
  },
  cloudSignedIn: false,
  beginCloudSignIn: vi.fn(),
  ensureSignInResumed: vi.fn(),
  resumed: null as { cancel: () => void } | null,
  refusedToken: null as string | null,
  savePendingSignIn: vi.fn(async () => {}),
  clearPendingSignIn: vi.fn(async () => {}),
  completeCloudSignIn: vi.fn(async () => {}),
  loadConnection: vi.fn(async () => null as unknown),
  notice: vi.fn(),
}));

vi.mock('../../store/connectionStore', () => ({
  useConnectionStore: Object.assign(
    (sel: (s: typeof h.connState) => unknown) => sel(h.connState),
    { getState: () => h.connState },
  ),
}));
vi.mock('../../store/relayDocumentStore', () => ({
  useIsCloudSignedIn: () => h.cloudSignedIn,
}));
vi.mock('../../collaboration', () => ({
  useCollaborationStore: (sel: (s: unknown) => unknown) =>
    sel({ error: null, signOut: vi.fn() }),
  useIsRelaySessionLive: () => false,
}));
vi.mock('../../store/persistenceStore', () => ({
  usePersistenceStore: (sel: (s: unknown) => unknown) => sel({ currentDocumentId: null }),
}));
vi.mock('../../store/notificationStore', () => ({
  useNotificationStore: { getState: () => ({ success: h.notice, error: vi.fn(), info: vi.fn() }) },
}));
vi.mock('../../services/removeWorkspace', () => ({ removeCurrentWorkspace: vi.fn() }));
vi.mock('../../api/webClient', () => ({
  // `getWorkspaceMembers` backs the signed-in identity lookup (JP-456): the
  // relay token carries only `sub`, so the display name comes from the roster.
  webClient: {
    leaveWorkspace: vi.fn(),
    getWorkspaceMembers: vi.fn(async () => []),
  },
  WebClientError: class extends Error {},
}));
vi.mock('../confirm/confirmStore', () => ({
  confirmDialog: vi.fn(),
  useConfirmStore: { getState: () => ({ current: null }), subscribe: () => () => {} },
}));
vi.mock('../../api/relayConnection', () => ({
  loadConnection: h.loadConnection,
  clearJwt: vi.fn(),
  DEFAULT_CLOUD_BASE_URL: 'http://web',
  WORKSPACE_URL_BASE: 'space.docushark.app',
  workspaceNamed: () => undefined,
}));
vi.mock('../../api/completeCloudSignIn', () => ({ completeCloudSignIn: h.completeCloudSignIn }));
vi.mock('../../api/cloudAuth', async () => {
  const actual = await vi.importActual<typeof import('../../api/cloudAuth')>('../../api/cloudAuth');
  return { ...actual, beginCloudSignIn: h.beginCloudSignIn };
});
vi.mock('../../api/pendingSignIn', () => ({
  savePendingSignIn: h.savePendingSignIn,
  clearPendingSignIn: h.clearPendingSignIn,
}));
vi.mock('../../api/resumeInterruptedSignIn', async () => {
  const actual = await vi.importActual<typeof import('../../api/resumeInterruptedSignIn')>('../../api/resumeInterruptedSignIn');
  return { wasCancelled: actual.wasCancelled, ensureSignInResumed: h.ensureSignInResumed, getActiveResume: () => h.resumed };
});
vi.mock('../../api/restoreCloudSession', () => ({ wasRefused: (token: string) => token === h.refusedToken }));
// Child surfaces talk to the control plane; they aren't under test here.
vi.mock('./WorkspaceSwitcher', () => ({ WorkspaceSwitcher: () => null }));
vi.mock('../components/RichSelect', () => ({
  RichSelect: ({ ariaLabel }: { ariaLabel?: string }) => <button type="button">{ariaLabel}</button>,
}));

const GRANT = {
  deviceCode: 'DEV-CODE',
  userCode: 'WXYZ-1234',
  verificationUri: 'http://web/auth/device?user_code=WXYZ-1234',
  intervalMs: 5000,
  expiresAt: Date.now() + 600_000,
  cloudBaseUrl: 'http://web',
  relayUrl: 'http://relay',
};

/** A promise with externally-callable settle functions. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Starts a sign-in in the panel, as far as its code being on screen. */
async function signInUpToTheCode() {
  const result = deferred<{ token: string; expiresAt: number; workspaceName?: string }>();
  h.beginCloudSignIn.mockResolvedValueOnce({
    userCode: 'WXYZ-1234',
    verificationUri: 'http://web/auth/device',
    verificationUriComplete: 'http://web/auth/device?user_code=WXYZ-1234',
    grant: GRANT,
    browserOpenFailed: false,
    result: result.promise,
    cancel: vi.fn(),
  });
  const onClose = vi.fn();
  const onBusyChange = vi.fn();
  const panel = <CloudConnectPanel onClose={onClose} onBusyChange={onBusyChange} />;
  const { rerender, unmount } = render(panel);
  fireEvent.click(await screen.findByRole('button', { name: 'Sign in with DocuShark Cloud' }));
  await screen.findByText('WXYZ-1234');
  /** The person approves it in the other tab. */
  const approve = () =>
    act(async () => result.resolve({ token: 'JWT', expiresAt: Date.now() + 60_000, workspaceName: 'Harbour Survey' }));
  /** What a stopped sign-in ends with, once its poll wakes. */
  const pollEnds = () => act(async () => result.reject(new CloudAuthError('cancelled', 'Sign-in cancelled.')));
  const again = () => rerender(<CloudConnectPanel onClose={onClose} onBusyChange={onBusyChange} />);
  return { onClose, onBusyChange, approve, pollEnds, unmount, rerender: again };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.completeCloudSignIn.mockResolvedValue(undefined);
  h.connState.status = 'disconnected';
  h.connState.user = null;
  h.connState.host = null;
  h.connState.workspaceFull = null;
  h.cloudSignedIn = false;
  h.resumed = null;
  h.refusedToken = null;
  h.loadConnection.mockResolvedValue(null);
  h.ensureSignInResumed.mockResolvedValue(null);
});
afterEach(cleanup);

describe('CloudConnectPanel — resuming an interrupted sign-in', () => {
  it('shows the stored code and joins the in-flight resume instead of a fresh form', async () => {
    const done = deferred<{ workspaceName?: string }>();
    h.ensureSignInResumed.mockResolvedValue({
      grant: GRANT,
      done: done.promise,
      cancel: vi.fn(),
    });

    render(<CloudConnectPanel onClose={vi.fn()} />);

    // The user sees the code they were already given — not "Sign in" again.
    expect(await screen.findByText('WXYZ-1234')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Sign in with DocuShark Cloud' })).toBeNull();

    // No new grant is requested; the existing one is what the user authorized.
    expect(h.beginCloudSignIn).not.toHaveBeenCalled();
  });

  it('closes once signed in, and leaves the token and the notice to the resume service', async () => {
    const done = deferred<{ workspaceName?: string }>();
    h.ensureSignInResumed.mockResolvedValue({
      grant: GRANT,
      done: done.promise,
      cancel: vi.fn(),
    });

    const onClose = vi.fn();
    render(<CloudConnectPanel onClose={onClose} />);
    await screen.findByText('WXYZ-1234');
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      done.resolve({ workspaceName: 'Workspace Alpha' });
    });

    expect(onClose).toHaveBeenCalledTimes(1);
    // Boot may already have committed the session; a second call here would
    // redeem the same token twice.
    expect(h.completeCloudSignIn).not.toHaveBeenCalled();
    expect(h.notice).not.toHaveBeenCalled();
  });

  it('surfaces a terminal resume failure as an error, not a silent reset', async () => {
    const done = deferred<never>();
    h.ensureSignInResumed.mockResolvedValue({
      grant: GRANT,
      done: done.promise,
      cancel: vi.fn(),
    });

    render(<CloudConnectPanel onClose={vi.fn()} />);
    await screen.findByText('WXYZ-1234');

    await act(async () => {
      done.reject(new Error('Device code expired. Please try again.'));
    });

    await waitFor(() =>
      expect(screen.getByText('Device code expired. Please try again.')).toBeTruthy(),
    );
  });
});

describe('CloudConnectPanel — once signed in', () => {
  it('closes, and a notice names the workspace', async () => {
    const { onClose, approve } = await signInUpToTheCode();
    expect(onClose).not.toHaveBeenCalled();
    await approve();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(h.notice.mock.calls).toEqual([['You’re signed in to Harbour Survey.']]);
  });

  it('closes when a saved session is used again', async () => {
    h.loadConnection.mockResolvedValue({ relayUrl: 'http://relay', jwt: 'JWT', jwtExpiresAt: null, workspaceName: 'Harbour Survey' });
    const onClose = vi.fn();
    render(<CloudConnectPanel onClose={onClose} />);
    await screen.findByText('Saved session token — sign in to resume');
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with DocuShark Cloud' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(h.beginCloudSignIn).not.toHaveBeenCalled();
    expect(h.notice.mock.calls).toEqual([['You’re signed in to Harbour Survey.']]);
  });

  it('asks for a code when the workspace has refused the saved session', async () => {
    h.loadConnection.mockResolvedValue({ relayUrl: 'http://relay', jwt: 'JWT', jwtExpiresAt: null, workspaceName: 'Harbour Survey' });
    h.refusedToken = 'JWT';
    render(<CloudConnectPanel onClose={vi.fn()} />);
    await act(async () => {}); // the saved session is read
    expect(screen.queryByText('Saved session token — sign in to resume')).toBeNull();
    cleanup();

    const { onClose } = await signInUpToTheCode();
    expect(h.completeCloudSignIn).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('doesn’t close a window that was opened since', async () => {
    const session = deferred<void>();
    h.completeCloudSignIn.mockReturnValue(session.promise);
    const { onClose, approve, unmount } = await signInUpToTheCode();
    await approve();
    unmount();
    await act(async () => session.resolve());
    expect(h.notice).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('stays open and says why when the session can’t be set up', async () => {
    h.completeCloudSignIn.mockRejectedValue(new Error('No room to save the session.'));
    const { onClose, approve } = await signInUpToTheCode();
    await approve();
    expect(await screen.findByText('No room to save the session.')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    expect(h.notice).not.toHaveBeenCalled();
  });

  it('shows the workspace to whoever opens it signed in, and stays open', async () => {
    h.cloudSignedIn = true;
    h.connState.user = { id: 'u1', username: 'justin', role: 'owner' };
    const onClose = vi.fn();
    render(<CloudConnectPanel onClose={onClose} />);
    expect(await screen.findByRole('button', { name: 'Sign out' })).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('CloudConnectPanel — dismissal guard', () => {
  it('stays busy, with the code on screen, until the session stands', async () => {
    const session = deferred<void>();
    h.completeCloudSignIn.mockReturnValue(session.promise);
    const { onClose, onBusyChange, approve, rerender } = await signInUpToTheCode();
    await approve();

    // The stores say "signed in" before the rest of it is done.
    h.cloudSignedIn = true;
    h.connState.user = { id: 'u1', username: 'justin', role: 'owner' };
    await act(async () => rerender());
    expect(screen.getByText('WXYZ-1234')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull();
    expect(onBusyChange).toHaveBeenLastCalledWith(true);
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => session.resolve());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('stays busy during the WS connect, with no device-code poll running', async () => {
    // `phase` is idle, so only `isConnecting` can hold the guard open. The rule
    // before JP-455 reported not-busy here.
    const onBusyChange = vi.fn();
    h.connState.status = 'connecting';

    render(<CloudConnectPanel onClose={vi.fn()} onBusyChange={onBusyChange} />);
    await waitFor(() => expect(onBusyChange).toHaveBeenLastCalledWith(true));

    h.connState.status = 'authenticating';
    cleanup();
    render(<CloudConnectPanel onClose={vi.fn()} onBusyChange={onBusyChange} />);
    await waitFor(() => expect(onBusyChange).toHaveBeenLastCalledWith(true));
  });

  it('reports not-busy once signed in, so the panel can be dismissed normally', async () => {
    const onBusyChange = vi.fn();
    h.cloudSignedIn = true;
    h.connState.user = { id: 'u1', username: 'justin', role: 'owner' };

    render(<CloudConnectPanel onClose={vi.fn()} onBusyChange={onBusyChange} />);
    await waitFor(() => expect(onBusyChange).toHaveBeenLastCalledWith(false));
  });
});

describe('CloudConnectPanel — grant lifecycle', () => {
  it('persists the grant before awaiting the token', async () => {
    const result = deferred<never>();
    h.beginCloudSignIn.mockResolvedValue({
      userCode: 'WXYZ-1234',
      verificationUri: 'http://web/auth/device',
      verificationUriComplete: 'http://web/auth/device?user_code=WXYZ-1234',
      grant: GRANT,
      browserOpenFailed: false,
      result: result.promise,
      cancel: vi.fn(),
    });

    render(<CloudConnectPanel onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in with DocuShark Cloud' }));

    // Saved while still awaiting — the whole point is surviving a teardown
    // that happens during the wait.
    await waitFor(() =>
      expect(h.savePendingSignIn).toHaveBeenCalledWith(
        expect.objectContaining({ deviceCode: 'DEV-CODE' }),
      ),
    );
  });

  it('clears the grant on explicit Cancel but NOT on unmount', async () => {
    const result = deferred<never>();
    const cancel = vi.fn();
    h.beginCloudSignIn.mockResolvedValue({
      userCode: 'WXYZ-1234',
      verificationUri: 'http://web/auth/device',
      verificationUriComplete: 'http://web/auth/device?user_code=WXYZ-1234',
      grant: GRANT,
      browserOpenFailed: false,
      result: result.promise,
      cancel,
    });

    const { unmount } = render(<CloudConnectPanel onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in with DocuShark Cloud' }));
    await screen.findByText('WXYZ-1234');
    h.clearPendingSignIn.mockClear();

    // Unmount is a dismissal or a re-render, NOT abandonment. Clearing here is
    // precisely what used to strand an already-authorized device.
    unmount();
    expect(cancel).toHaveBeenCalled();
    expect(h.clearPendingSignIn).not.toHaveBeenCalled();
  });

  it('clears the grant when the user cancels explicitly', async () => {
    const result = deferred<never>();
    h.beginCloudSignIn.mockResolvedValue({
      userCode: 'WXYZ-1234',
      verificationUri: 'http://web/auth/device',
      verificationUriComplete: 'http://web/auth/device?user_code=WXYZ-1234',
      grant: GRANT,
      browserOpenFailed: false,
      result: result.promise,
      cancel: vi.fn(),
    });

    render(<CloudConnectPanel onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in with DocuShark Cloud' }));
    await screen.findByText('WXYZ-1234');
    h.clearPendingSignIn.mockClear();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(h.clearPendingSignIn).toHaveBeenCalled());
  });
});

describe('CloudConnectPanel — a full workspace', () => {
  it('says why the open document is not syncing', () => {
    h.cloudSignedIn = true;
    h.connState.user = { id: 'u1', username: 'justin', role: 'owner' };
    h.connState.workspaceFull = 'connections';

    render(<CloudConnectPanel onClose={vi.fn()} />);

    expect(screen.getByText(/too many people and devices are connected/)).toBeTruthy();
    expect(screen.queryByText(/Nothing open yet/)).toBeNull();
  });
});

describe('CloudConnectPanel — a sign-in that was stopped', () => {
  it('Cancel stops one that was picked up after a reload', async () => {
    const cancel = vi.fn();
    h.resumed = { cancel };
    h.ensureSignInResumed.mockResolvedValue({ grant: GRANT, done: new Promise(() => {}), cancel });
    render(<CloudConnectPanel onClose={vi.fn()} />);
    await screen.findByText('WXYZ-1234');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(h.clearPendingSignIn).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole('button', { name: 'Sign in with DocuShark Cloud' })).toBeTruthy();
  });

  it('leaves the next one alone when its poll ends', async () => {
    const { pollEnds } = await signInUpToTheCode();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    h.beginCloudSignIn.mockResolvedValueOnce({
      userCode: 'NEXT-5678',
      verificationUri: 'http://web/auth/device',
      verificationUriComplete: 'http://web/auth/device?user_code=NEXT-5678',
      grant: { ...GRANT, deviceCode: 'NEXT', userCode: 'NEXT-5678' },
      browserOpenFailed: false,
      result: new Promise(() => {}),
      cancel: vi.fn(),
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in with DocuShark Cloud' }));
    await screen.findByText('NEXT-5678');
    h.clearPendingSignIn.mockClear();

    await pollEnds();
    expect(screen.getByText('NEXT-5678')).toBeTruthy();
    expect(h.clearPendingSignIn).not.toHaveBeenCalled();
  });

  it('is kept for later when the window was closed', async () => {
    const { unmount, pollEnds } = await signInUpToTheCode();
    unmount();
    await pollEnds();
    expect(h.clearPendingSignIn).not.toHaveBeenCalled();
  });
});

describe('CloudConnectPanel — blocked-popup copy', () => {
  it('tells the user to open the link when the browser did not open', async () => {
    const result = deferred<never>();
    h.beginCloudSignIn.mockResolvedValue({
      userCode: 'WXYZ-1234',
      verificationUri: 'http://web/auth/device',
      verificationUriComplete: 'http://web/auth/device?user_code=WXYZ-1234',
      grant: GRANT,
      browserOpenFailed: true,
      result: result.promise,
      cancel: vi.fn(),
    });

    render(<CloudConnectPanel onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in with DocuShark Cloud' }));

    // Claiming the browser opened when it didn't leaves the user staring at a
    // code with nowhere to type it.
    expect(await screen.findByText(/Open the verification page below/)).toBeTruthy();
    expect(screen.queryByText(/Your browser should have opened/)).toBeNull();
  });
});
