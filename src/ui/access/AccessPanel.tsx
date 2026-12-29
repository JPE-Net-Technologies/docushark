/**
 * Access panel (JP-456) — one place to answer "who can open this, and why?".
 *
 * Replaces two disconnected surfaces: `WorkspaceMembersSection` (members +
 * invites, buried inside the Cloud **sign-in** modal) and
 * `DocumentPermissionsDialog` (per-document shares, its own modal in a different
 * visual language, which dead-ended by telling you to go find the other one).
 *
 * **The structure is the inheritance chain**, starting with what was asked about.
 * Opened from a document:
 *
 *     This document        → the owner plus explicitly shared people
 *     Anyone with the link → whether it's published
 *     Collection           → placeholder; collections don't carry grants yet
 *     Workspace            → who is in it, and who that makes an owner of everything
 *
 * So the first bin somebody meets there takes a person off the document, not out of
 * the workspace. Opened from the workspace, there's no document, and it comes first.
 *
 * That shape is chosen because it makes provenance legible without knowing the
 * data model, and because a future access policy is simply another rung that
 * grants. It is drawn from the relay's rules (`relay/src/server/permissions.rs`
 * `resolve`), which are what actually gate access — an ordered walk over grant
 * sources, each granting a level or capping one:
 *
 *   1. document owner            → owner
 *   2. workspace owner           → owner on EVERY document (real inheritance)
 *   3. an unowned legacy document → editor (a draining carve-out)
 *   4. an explicit share         → edit or view
 *   5. workspace viewer role     → CAPS the result at view
 *   6. otherwise                 → no access
 *
 * Note step 6: plain workspace membership grants **nothing** on a document, and
 * the copy here says so. As of JP-458 the editor's own `getEffectivePermission`
 * agrees — both are pinned to `relay/tests/fixtures/permission-matrix.json`, so
 * this panel and the server can no longer drift apart silently.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, RefreshCw } from 'lucide-react';
import { ModalShell } from '../components/ModalShell';
import { webClient, WebClientError, type WorkspaceMember } from '../../api/webClient';
import { whatWentWrong } from '../../api/whatWentWrong';
import { userFromRelayToken } from '../../api/relayTokenUser';
import { useConnectionStore } from '../../store/connectionStore';
import { useDocumentRegistry } from '../../store/documentRegistry';
import { useAccessPanelStore, type AccessScope } from './accessPanelStore';
import { UNKNOWN_PERSON, usePersonName, useWorkspaceDirectory } from '../../store/workspaceDirectoryStore';
import { confirmDialog } from '../confirm/confirmStore';
import { WorkspaceRung } from './WorkspaceRung';
import { DocumentRung } from './DocumentRung';
import { PublishRung } from './PublishRung';
import { hasLeft } from './hasLeft';
import type { RemoteDocument } from '../../types/DocumentRegistry';
import './AccessPanel.css';

export interface AccessPanelProps {
  scope: AccessScope;
  documentId: string | null;
  /** A step to bring into view on open (Share → Publish a link, DSK-257). */
  focus?: 'publish' | null;
  onClose: () => void;
}

/**
 * One rung of the ladder. `granting` lights the node — a visual claim that this
 * level actually confers access, so the empty Collection rung reads as a slot
 * rather than as something broken.
 */
interface RungProps {
  name: string;
  summary: string;
  granting: boolean;
  muted?: boolean;
  rungRef?: React.Ref<HTMLLIElement>;
  children?: React.ReactNode;
}

function Rung({ name, summary, granting, muted = false, rungRef, children }: RungProps) {
  return (
    <li ref={rungRef} className={`access-rung${muted ? ' access-rung--muted' : ''}`}>
      <div className="access-rung__spine" aria-hidden="true">
        <span className={`access-rung__node${granting ? ' access-rung__node--on' : ''}`} />
      </div>
      <div className="access-rung__body">
        <div className="access-rung__head">
          <h3 className="access-rung__name">{name}</h3>
          <span className="access-rung__summary">{summary}</span>
        </div>
        {children}
      </div>
    </li>
  );
}

/** A placeholder until collections carry grants, so the shape is visible. */
function CollectionRung({ summary }: { summary: string }) {
  return <Rung name="Collection" summary={summary} granting={false} muted />;
}

export function AccessPanel({ scope, documentId, focus = null, onClose }: AccessPanelProps) {
  const entries = useDocumentRegistry((s) => s.entries);
  const record = documentId ? entries[documentId]?.record : undefined;
  const remote = record && record.type === 'remote' ? (record as RemoteDocument) : undefined;

  const [roster, setRoster] = useState<WorkspaceMember[]>([]);
  const [loading, setLoading] = useState(true);
  // `refused`: the website answered, and it's about this person rather than the list.
  const [rosterError, setRosterError] = useState<{ said: string; refused: boolean } | null>(null);

  // One roster fetch for the whole panel — both rungs read it, so fetching per
  // rung would double the control-plane round-trip on every open.
  const loadRoster = useCallback(async () => {
    setLoading(true);
    setRosterError(null);
    try {
      const members = await webClient.getWorkspaceMembers();
      setRoster(members);
      // JP-459: seed the shared directory from the fetch we just made, so the
      // document browser's avatars and "last edited by" resolve to people
      // without a second round-trip. This panel keeps its own copy because it
      // also renders roles and drives invites — the directory is names only.
      useWorkspaceDirectory.getState().setMembers(members);
    } catch (err) {
      setRoster([]);
      const refused = err instanceof WebClientError && (err.code === 'not_signed_in' || err.status === 401 || err.status === 403);
      setRosterError({ said: whatWentWrong(err, 'Try again in a moment.'), refused });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadRoster();
  }, [loadRoster]);

  // Opened to publish: bring that step into view once it's there.
  const publishRef = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (focus === 'publish') publishRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [focus, remote, loading]);

  // Whoever is looking: the person named by the token the list was asked for with.
  const token = useConnectionStore((s) => s.token);
  const signedInAs = useMemo(() => (token ? userFromRelayToken(token)?.id : undefined), [token]);
  // Only `owner` — `WorkspaceRole` is owner | member | viewer. The relay also
  // honours a legacy `admin` role, but the control plane never issues one, so
  // treating it as a live case here would be dead code.
  const owners = useMemo(() => roster.filter((m) => m.role === 'owner'), [roster]);

  // Document scope needs a document; a non-relay (local) doc has no sharing
  // model at all, so say so rather than rendering an inert rung.
  const showDocumentRung = scope === 'document' && documentId !== null;

  // Same problem as the signed-in card: `ownerName` is frequently missing, or a
  // UUID. The roster names them before either is put in front of a customer.
  const ownerName = usePersonName(remote?.ownerId, remote?.ownerName);
  const ownerSummary = useMemo(() => {
    if (!remote) return 'Only workspace documents can be shared';
    if (remote.ownerId === signedInAs) return 'You own it';
    if (hasLeft(remote.ownerId, roster)) return 'Its owner has left the workspace';
    return ownerName === UNKNOWN_PERSON ? 'Its owner isn’t known here' : `${ownerName} owns it`;
  }, [remote, roster, signedInAs, ownerName]);

  // Changes under "This document" that aren't saved go with the panel, however it's
  // closed (the X, Escape, a click outside), so it asks first.
  const unsaved = useRef(false);
  const noteUnsaved = useCallback((now: boolean) => {
    unsaved.current = now;
  }, []);
  const asking = useRef(false);
  const requestClose = useCallback(async () => {
    if (asking.current) return;
    if (unsaved.current) {
      asking.current = true;
      const discard = await confirmDialog({
        title: 'Discard changes?',
        message: 'Your changes to who has access to this document aren’t saved yet.',
        confirmLabel: 'Discard changes',
        cancelLabel: 'Keep editing',
        danger: true,
      });
      asking.current = false;
      if (!discard) return;
    }
    onClose();
  }, [onClose]);

  const subtitle = showDocumentRung ? (record?.name ?? 'Document') : undefined;

  return (
    <ModalShell
      title="Access"
      subtitle={subtitle}
      onClose={requestClose}
      className="access-panel"
    >
      {loading ? (
        <p className="access-panel__loading" role="status">
          <Loader2 size={14} className="access-panel__spin" aria-hidden="true" /> Loading access…
        </p>
      ) : rosterError ? (
        <div className="access-panel__notice" role="alert">
          <p>The people in this workspace couldn’t be loaded. {rosterError.said}</p>
          {rosterError.refused ? null : (
            <p className="access-panel__hint">
              A self-hosted or offline workspace has no member directory. Document
              sharing still works below.
            </p>
          )}
          <button type="button" className="access-panel__btn" onClick={() => void loadRoster()}>
            <RefreshCw size={14} aria-hidden="true" /> Try again
          </button>
        </div>
      ) : null}

      <ol className="access-ladder">
        {showDocumentRung ? (
          <Rung name="This document" summary={ownerSummary} granting={!!remote}>
            {remote ? (
              <DocumentRung
                documentId={documentId!}
                record={remote}
                roster={roster}
                rosterLoading={loading}
                onUnsavedChange={noteUnsaved}
              />
            ) : (
              <p className="access-panel__hint">
                This document is on this device only. Move it to the workspace to
                share it with people.
              </p>
            )}
          </Rung>
        ) : null}

        {showDocumentRung && remote ? (
          <Rung
            name="Anyone with the link"
            summary={'Publish a read-only snapshot to the web'}
            granting={false}
            rungRef={publishRef}
          >
            {/* Publishing is the widest grant on the ladder — the rung itself
                reports live/stale/off state and owns all publish actions. */}
            <PublishRung
              documentId={documentId!}
              canManage={remote.permission === 'owner'}
            />
          </Rung>
        ) : null}

        {showDocumentRung ? <CollectionRung summary="Collections don’t grant access yet" /> : null}

        <Rung
          name="Workspace"
          summary={
            owners.length > 0
              ? `${roster.length} ${roster.length === 1 ? 'member' : 'members'} · ${owners.length} with full access`
              : `${roster.length} ${roster.length === 1 ? 'member' : 'members'}`
          }
          granting
        >
          <WorkspaceRung roster={roster} currentUserId={signedInAs} onRosterChange={setRoster} />
        </Rung>

        {showDocumentRung ? null : <CollectionRung summary="Not available yet" />}
      </ol>
    </ModalShell>
  );
}

/** Portal host — mount once at the app root, beside `<CloudSignInHost/>`. */
export function AccessPanelHost() {
  const isOpen = useAccessPanelStore((s) => s.isOpen);
  const scope = useAccessPanelStore((s) => s.scope);
  const documentId = useAccessPanelStore((s) => s.documentId);
  const focus = useAccessPanelStore((s) => s.focus);
  const close = useAccessPanelStore((s) => s.close);

  if (!isOpen) return null;
  return <AccessPanel scope={scope} documentId={documentId} focus={focus} onClose={close} />;
}

export default AccessPanel;
