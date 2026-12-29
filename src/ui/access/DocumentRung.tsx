/**
 * Document rung of the access ladder (JP-456) — the owner plus the people
 * explicitly given access to THIS document.
 *
 * Ported from `DocumentPermissionsDialog`. Behaviour preserved: pick from the
 * workspace roster, set view/edit, revoke, transfer ownership, and flag shares
 * held by people who have since left the workspace. Two things change:
 *
 *  - **Saving is explicit, and says so.** The old dialog mutated a local list
 *    and only pushed on "Save Changes", which is easy to miss on the way out;
 *    the pending-change count is now stated next to the button, and the panel
 *    asks before it closes on changes that aren't saved.
 *  - **Provenance is shown.** A row says whether access comes from ownership,
 *    from being a workspace owner/admin (who hold owner rights on every
 *    document), or from a direct share — the question the split UI never answered.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { whatWentWrongWithDocument } from '../../api/whatWentWrong';
import { useUserStore } from '../../store/userStore';
import { getEffectivePermission, useRelayDocumentStore } from '../../store/relayDocumentStore';
import { handedOver } from '../../store/handedOver';
import { useNotificationStore } from '../../store/notificationStore';
import { confirmDialog } from '../confirm/confirmStore';
import { RichSelect, type RichSelectItem } from '../components/RichSelect';
import { InitialsAvatar } from '../components/InitialsAvatar';
import { RoleBadge } from '../components/RoleBadge';
import { resolvePersonName, UNKNOWN_PERSON, usePersonName } from '../../store/workspaceDirectoryStore';
import type { WorkspaceMember } from '../../api/webClient';
import type { RemoteDocument } from '../../types/DocumentRegistry';
import { makeOwnerQuestion, type OwnerNow } from './makeOwnerQuestion';
import { hasLeft } from './hasLeft';

type SharePermission = 'view' | 'edit' | 'none';

const PERMISSION_ITEMS: RichSelectItem<SharePermission>[] = [
  { value: 'edit', label: 'Can edit' },
  { value: 'view', label: 'Can view' },
  { value: 'none', label: 'Remove access' },
];

const ADD_PERMISSION_ITEMS: RichSelectItem<'view' | 'edit'>[] = [
  { value: 'view', label: 'Can view' },
  { value: 'edit', label: 'Can edit' },
];

interface ShareRow {
  userId: string;
  username: string;
  permission: SharePermission;
}

/** Said to whoever may not, and when the workspace refuses it. */
const OWNERS_ONLY = 'Only the document’s owner or the workspace’s owner can change who has access.';

export interface DocumentRungProps {
  documentId: string;
  record: RemoteDocument;
  roster: WorkspaceMember[];
  /** The roster hasn't come yet: nobody's role is known. */
  rosterLoading: boolean;
  /** Told when there are changes here that closing the panel would lose, and when there are none any more. */
  onUnsavedChange: (unsaved: boolean) => void;
}

export function DocumentRung({ documentId, record, roster, rosterLoading, onUnsavedChange }: DocumentRungProps) {
  const currentUser = useUserStore((s) => s.currentUser);
  const updateDocumentShares = useRelayDocumentStore((s) => s.updateDocumentShares);
  const transferDocumentOwnership = useRelayDocumentStore((s) => s.transferDocumentOwnership);
  const metadata = useRelayDocumentStore((s) => s.relayDocuments[documentId]);

  // The relay replaces the whole share list on a save, so it can't be edited
  // before the workspace's listing has brought it: a save would drop every
  // share not on the screen (DSK-94).
  const sharesLoaded = metadata !== undefined;
  const canManage = record.permission === 'owner' && sharesLoaded;

  // What's been changed here and not saved, by person. Kept apart from the saved
  // list, which is read again now and then: coming back to the window does it.
  const [changes, setChanges] = useState<Record<string, ShareRow>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [addUserId, setAddUserId] = useState('');
  const [addPermission, setAddPermission] = useState<'view' | 'edit'>('view');

  // As the workspace has them. Owner and self are represented separately (owner
  // as its own row, self as "You"), so they're excluded from the editable list.
  const savedShares = useMemo(
    () =>
      (metadata?.sharedWith ?? [])
        .filter((s) => s.userId !== record.ownerId && s.userId !== currentUser?.id)
        // JP-459: `userName` on a stored share is an account UUID on anything
        // written before names were resolved at display time. Resolve it here,
        // once, so every use below (rows, confirm copy, transfer) reads a person.
        .map((s): ShareRow => ({
          userId: s.userId,
          username: resolvePersonName(s.userId, s.userName),
          permission: s.permission,
        })),
    // The roster isn't read here: it brings the names `resolvePersonName` looks up.
    [metadata, record.ownerId, currentUser?.id, roster],
  );

  /** The changes that would make a difference if they were saved, by somebody who still may. */
  const unsaved = useMemo(() => {
    if (!canManage) return [];
    const saved = new Map(savedShares.map((s) => [s.userId, s.permission]));
    return Object.values(changes).filter(
      (c) => c.userId !== record.ownerId && c.permission !== (saved.get(c.userId) ?? 'none'),
    );
  }, [canManage, changes, savedShares, record.ownerId]);

  const shares = useMemo(() => {
    const rows = new Map(savedShares.map((s) => [s.userId, s]));
    for (const row of unsaved) rows.set(row.userId, row);
    return [...rows.values()];
  }, [savedShares, unsaved]);

  const change = useCallback((rows: ShareRow[]) => {
    setChanges((prev) => ({ ...prev, ...Object.fromEntries(rows.map((row) => [row.userId, row])) }));
    setError(null);
    setSaved(null);
  }, []);

  /**
   * The document's owner as a person. `ownerName` is often absent (docs created
   * by MCP, or before display names were stamped), or the raw `ownerId`; the
   * roster holds the real name against the same id. Never the id itself.
   */
  const ownerLabel = usePersonName(record.ownerId, record.ownerName);

  /** A share held by someone no longer in the workspace — an orphaned grant. */
  const isFormerMember = useCallback((userId: string) => hasLeft(userId, roster), [roster]);
  const ownerLeft = isFormerMember(record.ownerId);

  /**
   * Workspace owners hold owner rights on EVERY document in the workspace —
   * `get_user_permission` returns Owner for `wsp[].role == "owner"` before it
   * ever looks at shares. That's the inheritance the ladder exists to show.
   */
  const inheritedOwners = useMemo(
    () => roster.filter((m) => m.role === 'owner' && m.userId !== record.ownerId),
    [roster, record.ownerId],
  );

  const addable = useMemo(() => {
    const taken = new Set(shares.map((s) => s.userId));
    return roster.filter(
      (m) =>
        m.userId !== record.ownerId &&
        !taken.has(m.userId) &&
        !inheritedOwners.some((o) => o.userId === m.userId),
    );
  }, [roster, shares, record.ownerId, inheritedOwners]);

  // Grants held by people who have left the workspace (DSK-17). They're inert:
  // a token for this workspace needs live membership, so these people can't
  // open the document. Still listed, they inflate who has access.
  const formerRows = useMemo(
    () => shares.filter((s) => s.permission !== 'none' && isFormerMember(s.userId)),
    [shares, isFormerMember],
  );

  /** Mark every former member's grant for removal; Save writes it, as any change here. */
  const removeFormerMembers = useCallback(
    () => change(formerRows.map((s) => ({ ...s, permission: 'none' }))),
    [formerRows, change],
  );

  const handleAdd = useCallback(() => {
    const member = roster.find((m) => m.userId === addUserId);
    if (!member || shares.some((s) => s.userId === member.userId)) return;
    change([{ userId: member.userId, username: member.displayName, permission: addPermission }]);
    setAddUserId('');
    setAddPermission('view');
  }, [roster, addUserId, addPermission, shares, change]);

  const onScreen = useRef(false);
  useEffect(() => {
    onScreen.current = true;
    return () => {
      onScreen.current = false;
    };
  }, []);
  const failed = useCallback((what: string, error: unknown) => {
    const said = `${what} ${whatWentWrongWithDocument(error, 'Try again in a moment.', OWNERS_ONLY)}`;
    // Closed meanwhile: nothing here is left to say it.
    if (onScreen.current) setError(said);
    else useNotificationStore.getState().error(said);
  }, []);

  const handleSave = useCallback(async () => {
    setSaving(true);
    setError(null);
    setSaved(null);
    try {
      // JP-459: `s.username` is resolved for display and may be the
      // "Unknown user" placeholder, which must never be persisted as someone's
      // name. Write the roster's real name when we have one, else the id — the
      // same value the field held before, and harmless now that every surface
      // resolves at display time.
      const next = shares
        .filter((s) => s.permission !== 'none')
        .map((s) => ({
          userId: s.userId,
          userName: roster.find((m) => m.userId === s.userId)?.displayName || s.userId,
          permission: s.permission,
        }));
      await updateDocumentShares(documentId, next);
      setSaved(`Saved — ${next.length} ${next.length === 1 ? 'person has' : 'people have'} access`);
      // Only what went with this save: a row changed since is still unsaved.
      setChanges((now) => Object.fromEntries(Object.entries(now).filter(([id, row]) => row !== changes[id])));
    } catch (err) {
      failed(`Who has access to “${record.name}” couldn’t be saved.`, err);
    } finally {
      setSaving(false);
    }
  }, [shares, changes, roster, documentId, record.name, updateDocumentShares, failed]);

  /** Whose the document is now, and what they can do with it once it's `to`'s. */
  const ownerNow = useCallback(
    (to: ShareRow): OwnerNow => {
      if (!metadata || !currentUser || !record.ownerId) return { who: 'nobody' };
      if (record.ownerId.startsWith('service:')) return { who: 'integration' };
      const after = handedOver(metadata, { id: to.userId, name: to.username }, currentUser.id);
      const role = roster.find((m) => m.userId === record.ownerId)?.role;
      if (record.ownerId === currentUser.id) {
        return { who: 'you', afterwards: getEffectivePermission(after, currentUser.id, role ?? currentUser.role) };
      }
      return {
        who: 'somebody',
        name: ownerLabel === UNKNOWN_PERSON ? null : ownerLabel,
        left: ownerLeft,
        afterwards: getEffectivePermission(after, record.ownerId, role),
      };
    },
    [metadata, currentUser, record.ownerId, roster, ownerLabel, ownerLeft],
  );

  const handleTransfer = useCallback(
    async (row: ShareRow) => {
      const others = unsaved.some((c) => c.userId !== row.userId);
      if (!(await confirmDialog(makeOwnerQuestion(row.username, ownerNow(row), others)))) return;
      setSaving(true);
      setError(null);
      setSaved(null);
      try {
        // As in a save: a real name, or the id, never "Unknown user".
        const name = roster.find((m) => m.userId === row.userId)?.displayName || row.userId;
        await transferDocumentOwnership(documentId, row.userId, name);
        setSaved(`${row.username} now owns this document`);
      } catch (err) {
        failed(`${row.username} couldn’t be made the owner of “${record.name}”.`, err);
      } finally {
        setSaving(false);
      }
    },
    [documentId, record.name, roster, unsaved, ownerNow, transferDocumentOwnership, failed],
  );

  /** Whether somebody could do anything with being the owner: not from outside the workspace, and not as a Viewer. */
  const canOwn = useCallback(
    (userId: string) =>
      !rosterLoading && !isFormerMember(userId) && roster.find((m) => m.userId === userId)?.role !== 'viewer',
    [roster, rosterLoading, isFormerMember],
  );

  // A save on its way isn't lost by closing the panel.
  const wouldBeLost = unsaved.length > 0 && !saving;
  useEffect(() => {
    onUnsavedChange(wouldBeLost);
    return () => onUnsavedChange(false);
  }, [wouldBeLost, onUnsavedChange]);

  return (
    <div className="access-rung__content">
      <ul className="access-people">
        <li className="access-person">
          <InitialsAvatar name={ownerLabel} />
          <span className="access-person__id">
            <span className="access-person__name">
              {ownerLabel}
              {record.ownerId === currentUser?.id ? (
                <span className="access-person__you">You</span>
              ) : null}
              {ownerLeft ? <FormerMemberFlag /> : null}
            </span>
            {ownerLeft ? <FormerMemberNote /> : null}
          </span>
          <RoleBadge role="owner" />
        </li>

        {inheritedOwners.map((m) => (
          <li key={m.userId} className="access-person">
            <InitialsAvatar name={m.displayName} />
            <span className="access-person__id">
              <span className="access-person__name">{m.displayName}</span>
              {m.email ? <span className="access-person__sub">{m.email}</span> : null}
            </span>
            {/* The ladder's whole point: say WHERE this access comes from. */}
            <span className="access-via">owns the workspace</span>
          </li>
        ))}

        {shares.map((row) => (
          <li
            key={row.userId}
            className={`access-person${row.permission === 'none' ? ' access-person--revoked' : ''}`}
          >
            <InitialsAvatar name={row.username} />
            <span className="access-person__id">
              <span className="access-person__name">
                {row.username}
                {isFormerMember(row.userId) ? <FormerMemberFlag /> : null}
              </span>
              {isFormerMember(row.userId) ? <FormerMemberNote /> : null}
            </span>
            <span className="access-via access-via--direct">shared directly</span>
            {canManage ? (
              <RichSelect
                value={row.permission}
                onChange={(permission) => change([{ ...row, permission }])}
                items={PERMISSION_ITEMS}
                ariaLabel={`Access for ${row.username}`}
                minWidth={128}
              />
            ) : (
              <RoleBadge role={row.permission === 'edit' ? 'edit' : 'view'} />
            )}
            {canManage && row.permission === 'edit' && canOwn(row.userId) ? (
              <button
                type="button"
                className="access-panel__btn access-panel__btn--compact"
                onClick={() => void handleTransfer(row)}
                disabled={saving}
              >
                Make owner
              </button>
            ) : null}
          </li>
        ))}
      </ul>

      {canManage && formerRows.length > 0 ? (
        <div className="access-former" role="note">
          <span>
            {formerRows.length === 1
              ? 'One person listed here has left the workspace.'
              : `${formerRows.length} people listed here have left the workspace.`}{' '}
            Their access does nothing now; removing it tidies the list.
          </span>
          <button
            type="button"
            className="access-panel__btn access-panel__btn--compact"
            onClick={removeFormerMembers}
            disabled={saving}
          >
            Remove their access
          </button>
        </div>
      ) : null}

      {canManage ? (
        <>
          <div className="access-add">
            <RichSelect
              value={addUserId}
              onChange={setAddUserId}
              items={[
                { value: '', label: addable.length ? 'Add someone…' : 'Nobody left to add' },
                ...addable.map((m) => ({ value: m.userId, label: m.displayName })),
              ]}
              ariaLabel="Add a person"
              minWidth={180}
            />
            <RichSelect
              value={addPermission}
              onChange={setAddPermission}
              items={ADD_PERMISSION_ITEMS}
              ariaLabel="Access level"
              minWidth={110}
            />
            <button
              type="button"
              className="access-panel__btn"
              onClick={handleAdd}
              disabled={!addUserId}
            >
              Add
            </button>
          </div>

          <div className="access-save">
            <button
              type="button"
              className="access-panel__btn access-panel__btn--primary"
              onClick={() => void handleSave()}
              disabled={unsaved.length === 0 || saving}
            >
              {saving ? (
                <Loader2 size={14} className="access-panel__spin" aria-hidden="true" />
              ) : null}
              {unsaved.length > 0 ? `Save ${unsaved.length} change${unsaved.length === 1 ? '' : 's'}` : 'Save changes'}
            </button>
            {/* Stated, not implied: the old dialog let people walk away from
                unsaved permission edits with no signal at all. */}
            {unsaved.length > 0 ? (
              <span className="access-save__note">Nothing changes until you save.</span>
            ) : null}
          </div>
        </>
      ) : (
        <p className="access-panel__hint">
          {sharesLoaded
            ? OWNERS_ONLY
            : 'Who has access shows here, and can be changed, once the workspace’s documents have loaded.'}
        </p>
      )}

      {error ? (
        <p className="access-panel__error" role="alert">
          {error}
        </p>
      ) : null}
      {saved ? (
        <p className="access-panel__ok" role="status">
          {saved}
        </p>
      ) : null}
    </div>
  );
}

function FormerMemberFlag() {
  return (
    <span className="access-person__flag" title="No longer in this workspace">
      Former member
    </span>
  );
}

/** Said on the row, not only in a tooltip a touch screen never shows (DSK-17). */
function FormerMemberNote() {
  return (
    <span className="access-person__sub access-person__sub--note">Left the workspace, so they can no longer open this document</span>
  );
}

export default DocumentRung;
