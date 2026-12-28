/**
 * PeopleStack (JP-444) — the People cell on document rows/cards: an
 * initials-avatar stack of everyone who can open the document (owner first,
 * then shares, then whoever owns the workspace), overflowing into "+N". Colors
 * are deterministic per user id so the same person reads consistently across
 * rows.
 *
 * When the caller can manage access, the stack is a button opening the
 * permissions dialog — the avatars ARE the sharing entry, not decoration.
 */
import { useMemo } from 'react';
import type { DocumentRecord } from '../../types/DocumentRegistry';
import {
  resolvePersonName,
  useWorkspaceDirectory,
  UNKNOWN_PERSON,
} from '../../store/workspaceDirectoryStore';
import type { WorkspaceMember } from '../../api/webClient';
import './PeopleStack.css';

interface Person {
  id: string;
  name: string;
  why: 'owner' | 'shared' | 'workspace';
}

/** Turns a user id + whatever name the record carries into a display name. */
export type NameResolver = (id: string, stored: string | undefined) => string;

/**
 * Owner first, then shares, then the workspace's owners, who can do everything with every
 * document in it, shared with them or not. Skips entries without identity; somebody with
 * several reasons is listed once, with the one that gives them most.
 *
 * `resolve` is injected rather than read from a store so this stays a pure
 * function — it is the unit-testable half, and the store subscription belongs to
 * the component. Defaults to the record's own strings, which is what the caller
 * wants in tests and is never what it wants in the UI: those strings are account
 * UUIDs (JP-459), so `PeopleStack` always passes the real resolver.
 */
export function peopleForRecord(
  record: DocumentRecord,
  resolve?: NameResolver,
  workspaceOwners: WorkspaceMember[] = [],
): Person[] {
  // Local docs have no roster; external (guest) snapshots carry NO people
  // fields at all — the published projection strips identity by design.
  if (record.type === 'local' || record.type === 'external') return [];
  const out: Person[] = [];
  const seen = new Set<string>();
  const push = (why: Person['why'], id: string | undefined, name: string | undefined) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    out.push({ id, name: resolve ? resolve(id, name) : name || UNKNOWN_PERSON, why });
  };
  push('owner', record.ownerId, record.ownerName);
  for (const share of record.sharedWith ?? []) {
    if (!workspaceOwners.some((m) => m.userId === share.userId)) push('shared', share.userId, share.userName);
  }
  for (const member of workspaceOwners) push('workspace', member.userId, member.displayName);
  return out;
}

/** The people with a document, by the names and the owners the workspace's directory has now. */
export function peopleWith(record: DocumentRecord): Person[] {
  const { members, workspaceId } = useWorkspaceDirectory.getState();
  // The roster of another workspace says nothing about this document.
  const roster = 'workspaceId' in record && record.workspaceId === workspaceId ? Object.values(members) : [];
  return peopleForRecord(record, resolvePersonName, roster.filter((m) => m.role === 'owner'));
}

/** Stable small hash → hue, so a user's avatar color never shifts. */
export function personHue(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0;
  return ((h % 360) + 360) % 360;
}

function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '?';
  if (words.length === 1) return words[0]!.slice(0, 2).toUpperCase();
  return (words[0]![0]! + words[1]![0]!).toUpperCase();
}

const MAX_AVATARS = 3;

export interface PeopleStackProps {
  record: DocumentRecord;
  /** Open the permissions dialog; when absent the stack is display-only. */
  onOpenAccess?: (() => void) | undefined;
}

export function PeopleStack({ record, onOpenAccess }: PeopleStackProps) {
  // Subscribe so avatars re-label the moment the directory loads, rather than
  // showing UUIDs until something else happens to re-render the row.
  const members = useWorkspaceDirectory((s) => s.members);
  const membersOf = useWorkspaceDirectory((s) => s.workspaceId);
  // It reads the store itself; `members` makes its answer a fresh one.
  const people = useMemo(() => peopleWith(record), [record, members, membersOf]);

  if (people.length === 0) {
    return (
      <span className="people-stack people-stack--none" aria-label="No collaborator information">
        —
      </span>
    );
  }

  const shown = people.slice(0, MAX_AVATARS);
  const overflow = people.length - shown.length;
  const names = (why: Person['why']) => people.filter((p) => p.why === why).map((p) => p.name).join(', ');
  const label = [
    names('owner') && `Owner: ${names('owner')}`,
    names('shared') && `Shared with ${names('shared')}`,
    names('workspace') && `Owns the workspace: ${names('workspace')}`,
    onOpenAccess && 'Click to manage access',
  ]
    .filter(Boolean)
    .join(' · ');

  const body = (
    <>
      {shown.map((p) => (
        <span
          key={p.id}
          className="people-stack__avatar"
          style={{ background: `hsl(${personHue(p.id)} 38% 46%)` }}
          aria-hidden="true"
        >
          {initials(p.name)}
        </span>
      ))}
      {overflow > 0 && (
        <span className="people-stack__avatar people-stack__avatar--more" aria-hidden="true">
          +{overflow}
        </span>
      )}
    </>
  );

  if (onOpenAccess) {
    return (
      <button
        type="button"
        className="people-stack people-stack--button"
        title={label}
        aria-label={label}
        onClick={(e) => {
          e.stopPropagation();
          onOpenAccess();
        }}
      >
        {body}
      </button>
    );
  }
  return (
    <span className="people-stack" title={label} aria-label={label}>
      {body}
    </span>
  );
}

export default PeopleStack;
