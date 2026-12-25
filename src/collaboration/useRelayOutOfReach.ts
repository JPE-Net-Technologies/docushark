/**
 * Whether the relay can't be reached for the session that's starting (DSK-318).
 *
 * With a sign-in, a document's views wait for the relay before they follow its
 * Y.Doc. Offline that wait never ended, and what was drawn meanwhile was never
 * captured: it went when the connection came back. So the wait ends, and this
 * device's sync data is taken for what there is, when:
 * - the browser is offline;
 * - an attempt to connect fails;
 * - nothing has come of it for a while.
 *
 * That sync data can be behind, so while the browser is online it's brought up
 * to date over REST first. That may work where sockets are blocked, or while
 * the relay restarts.
 *
 * Not when the relay answered and is taking its time, or refused the document:
 * a document it doesn't have is saved over REST, and its sync data may be old.
 */

import { useEffect, useState } from 'react';
import { useConnectionStore, type ConnectionStatus } from '../store/connectionStore';
import { useCollaborationStore } from './collaborationStore';
import { mergeRelayYdoc } from './prefetchYdoc';

/** How long to wait for a connection that neither opens nor fails. */
export const RELAY_WAIT_MS = 15_000;
/** How long REST gets to bring the sync data up to date. */
const CATCH_UP_MS = 3_000;

const hasFailed = (status: ConnectionStatus) => status === 'error' || status === 'disconnected';

/** `waiting`: the views are waiting for the relay. The answer is about this `session` alone. */
export function useRelayOutOfReach(waiting: boolean, session: number): boolean {
  const [givenUpOn, setGivenUpOn] = useState<number | null>(null);
  useEffect(() => {
    if (!waiting) return undefined;
    let catchingUp = false;
    const giveUp = () => {
      if (useConnectionStore.getState().status === 'authenticated') return;
      const { config, getYjsDocument } = useCollaborationStore.getState();
      const doc = getYjsDocument()?.getDoc();
      if (!navigator.onLine || !config || !doc) {
        setGivenUpOn(session);
      } else if (!catchingUp) {
        catchingUp = true;
        const tooLong = new Promise((done) => setTimeout(done, CATCH_UP_MS));
        void Promise.race([mergeRelayYdoc(config.documentId, doc), tooLong]).then(() => {
          // The relay may have answered meanwhile. Then it's waited for after all.
          if (useConnectionStore.getState().status === 'authenticated') catchingUp = false;
          else setGivenUpOn(session);
        });
      }
    };
    // An attempt can fail before this, while the device's own data still loads.
    if (!navigator.onLine || hasFailed(useConnectionStore.getState().status)) giveUp();
    const timer = setTimeout(giveUp, RELAY_WAIT_MS);
    window.addEventListener('offline', giveUp);
    const unsubscribe = useConnectionStore.subscribe((state, before) => {
      if (state.status !== before.status && hasFailed(state.status)) giveUp();
    });
    return () => {
      clearTimeout(timer);
      window.removeEventListener('offline', giveUp);
      unsubscribe();
    };
  }, [waiting, session]);
  return waiting && givenUpOn === session;
}
