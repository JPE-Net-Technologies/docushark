/**
 * What the app does about signing in as it starts: go on with the session that
 * the website's hand-off began, or else with the saved one, open the editor,
 * and then tell somebody who came from the website where they are.
 */
import { getLastOpenedDocId, isRelayDocId } from '../store/persistenceStore';
import { importFromWebsite, type Arrival } from './authCallback';
import { loadConnection } from './relayConnection';
import { notifyCloudSessionExpired, restoreCloudSession } from './restoreCloudSession';
import { ensureSignInResumed } from './resumeInterruptedSignIn';
import { noticeNotSignedIn, noticeSignedIn, noticeStillSignedIn } from './signedInNotice';

export async function startSession(arrival: Arrival | null, openEditor: () => void): Promise<void> {
  const signedIn = arrival?.signedIn || (await restoreSavedSession(arrival !== null));
  openEditor();
  if (!arrival) return;
  if (!arrival.signedIn) {
    if (signedIn) noticeStillSignedIn((await loadConnection())?.workspaceName);
    else noticeNotSignedIn();
    return;
  }
  // An import opens its document itself.
  noticeSignedIn(arrival.workspaceName, { toDocuments: !arrival.importIntent });
  if (arrival.importIntent) await importFromWebsite(arrival.importIntent);
}

/**
 * Boot auto-sign-in (Lean): actually USE the saved relay token on restart.
 * Run BEFORE opening the last doc so the token is live in the connection
 * store first. For a relay-doc boot, JP-324 Slice 1 brings up the full WS
 * session (and loads the list) when the doc reopens, so we only assert the
 * token (proactiveList: false). For a local/no-doc boot we additionally load
 * the live cloud list over REST (race-free — no WS/engine).
 */
async function restoreSavedSession(fromWebsite: boolean): Promise<boolean> {
  try {
    const { status } = await restoreCloudSession({ proactiveList: !isRelayDocId(getLastOpenedDocId()) });
    if (status === 'restored') return true;
    // From the website, there's something to say anyway, with the same way on.
    if (status === 'expired' && !fromWebsite) notifyCloudSessionExpired();

    // JP-455: a sign-in interrupted by this restart (an evicted PWA, a
    // navigation) left a still-live grant. Pick the poll back up so the
    // authorize page's "it will finish signing in automatically" promise
    // holds. Non-blocking — no modal is opened, matching the existing
    // rule that the user chooses when to re-pair; if it succeeds, a
    // notice says so.
    void ensureSignInResumed().catch((err) => {
      console.error('[App] Resuming interrupted sign-in failed:', err);
    });
  } catch (err) {
    console.error('[App] Boot cloud-session restore failed:', err);
  }
  return false;
}
