import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { nanoid } from 'nanoid';
import type { BaseShape } from '../shapes/Shape';
import { mergeChanges } from './mergeChanges';
import { sharedBetweenTabs } from './sharedBetweenTabs';
import { resolveStyleAdapter } from './styleProfile';
import type {
  StyleProfileProperties,
  ShapeStyleUpdate,
  ResolvedExtractOptions,
} from './styleProfile';

// The profile value types now live in `./styleProfile/types` (the dependency
// root of the adapter layer). Re-export them here so existing import paths
// (`./styleProfileStore`) keep working unchanged.
export type { IconPosition, StyleProfileProperties } from './styleProfile';

/**
 * Where a profile lives, and therefore whether it travels between devices.
 *
 * - `local` — client-only, persisted to this browser/app profile. The default
 *   for everything created before JP-301 and for anyone not signed in.
 * - `workspace` — synced to the connected workspace's registry
 *   (`style-profiles.json`) and pulled down on any other signed-in device.
 *
 * Deliberately mirrors `CollectionScope`: the two concepts answer the same
 * question ("is this mine or my workspace's?") and a user should not have to
 * hold two different mental models for it.
 */
export type StyleProfileScope = 'local' | 'workspace';

/**
 * A saved style profile.
 */
export interface StyleProfile {
  id: string;
  name: string;
  properties: StyleProfileProperties;
  createdAt: number;
  /** Whether this profile is marked as a favorite */
  favorite: boolean;
  /**
   * Sync scope. Required rather than optional so every call site has to decide
   * — an absent scope silently defaulting to "workspace" would upload a user's
   * private styles without them asking.
   */
  scope: StyleProfileScope;
  /**
   * Collections this profile is scoped to, for filtering the manager down to a
   * per-project or per-client kit. Empty/absent = shows everywhere.
   *
   * Only meaningful for `workspace` profiles (collection ids are a workspace
   * concept). Ids are not validated against the collection store: a profile may
   * outlive a collection, and a dangling id degrades to "shows under All"
   * rather than to an error.
   */
  collectionIds?: string[];
}

/**
 * Style profile store state.
 */
interface StyleProfileState {
  profiles: StyleProfile[];
  /**
   * Ids of built-in default profiles the user has favorited. Built-ins are
   * immutable and seeded from code (not persisted), so their one allowed
   * mutation — the favorite flag — is tracked here as an overlay.
   */
  favoriteDefaultIds: string[];
  /** Profiles applied on this device, latest first (DSK-225). */
  recentProfileIds: string[];
}

/** Shape persisted to localStorage: user profiles only + the favorite overlay. */
interface PersistedStyleProfiles {
  profiles: StyleProfile[];
  favoriteDefaultIds: string[];
  recentProfileIds?: string[];
}

/**
 * Style profile store actions.
 */
interface StyleProfileActions {
  /** Add a new profile. Defaults to `local` scope — promotion is explicit. */
  addProfile: (
    name: string,
    properties: StyleProfileProperties,
    scope?: StyleProfileScope,
  ) => StyleProfile;
  /** Update an existing profile */
  updateProfile: (id: string, updates: Partial<Omit<StyleProfile, 'id' | 'createdAt'>>) => void;
  /**
   * Move a profile between local and workspace scope. Clearing `workspace`
   * also drops any collection tags, which are a workspace concept — a local
   * profile carrying workspace collection ids would be referencing something it
   * can no longer see.
   */
  setProfileScope: (id: string, scope: StyleProfileScope) => void;
  /** Replace a profile's collection tags (workspace-scoped profiles only). */
  setProfileCollections: (id: string, collectionIds: string[]) => void;
  /**
   * Replace the workspace-scoped slice of the store with what the relay
   * returned, leaving local profiles untouched. The relay is authoritative for
   * workspace profiles, exactly as it is for collection definitions.
   */
  hydrateWorkspaceProfiles: (profiles: StyleProfile[]) => void;
  /**
   * Drop the workspace-scoped slice, keeping local profiles and the built-ins.
   * Called on leaving a workspace so one workspace's styles never bleed into
   * the next session or into local-only use.
   */
  dropWorkspaceProfiles: () => void;
  /** Delete a profile */
  deleteProfile: (id: string) => void;
  /** Rename a profile */
  renameProfile: (id: string, name: string) => void;
  /** Remember that a profile was just applied. */
  noteProfileUsed: (id: string) => void;
  /** Toggle favorite status */
  toggleFavorite: (id: string) => void;
  /** Get a profile by ID */
  getProfile: (id: string) => StyleProfile | undefined;
  /** Clear all profiles */
  clearProfiles: () => void;
  /** Get profiles sorted with favorites first */
  getSortedProfiles: () => StyleProfile[];
}

/**
 * Default built-in profiles.
 */
const DEFAULT_PROFILES: StyleProfile[] = [
  {
    id: 'default-blue',
    name: 'Default Blue',
    properties: {
      fill: '#4a90d9',
      stroke: '#2c5282',
      strokeWidth: 2,
      opacity: 1,
      cornerRadius: 0,
    },
    createdAt: 0,
    favorite: false,
    scope: 'local',
  },
  {
    id: 'default-green',
    name: 'Fresh Green',
    properties: {
      fill: '#48bb78',
      stroke: '#276749',
      strokeWidth: 2,
      opacity: 1,
      cornerRadius: 8,
    },
    createdAt: 0,
    favorite: false,
    scope: 'local',
  },
  {
    id: 'default-orange',
    name: 'Warm Orange',
    properties: {
      fill: '#ed8936',
      stroke: '#c05621',
      strokeWidth: 2,
      opacity: 1,
      cornerRadius: 4,
    },
    createdAt: 0,
    favorite: false,
    scope: 'local',
  },
  {
    id: 'default-outline',
    name: 'Outline Only',
    properties: {
      fill: null,
      stroke: '#2c5282',
      strokeWidth: 2,
      opacity: 1,
    },
    createdAt: 0,
    favorite: false,
    scope: 'local',
  },
  {
    id: 'default-subtle',
    name: 'Subtle Gray',
    properties: {
      fill: '#e2e8f0',
      stroke: '#a0aec0',
      strokeWidth: 1,
      opacity: 0.9,
      cornerRadius: 4,
    },
    createdAt: 0,
    favorite: false,
    scope: 'local',
  },
];

/** Whether an id refers to a built-in default profile. */
export function isDefaultProfileId(id: string): boolean {
  return id.startsWith('default-');
}

/**
 * Build the runtime profile list: the canonical built-ins (seeded fresh from
 * code so they can never drift or be clobbered) followed by the user's saved
 * profiles. `favoriteDefaultIds` re-applies the user's favorite flags onto the
 * built-ins — the one mutation allowed on a default.
 */
export function seedProfiles(userProfiles: StyleProfile[], favoriteDefaultIds: readonly string[]): StyleProfile[] {
  const favSet = new Set(favoriteDefaultIds);
  const defaults = DEFAULT_PROFILES.map((d) => ({ ...d, favorite: favSet.has(d.id) }));
  const users = userProfiles.filter((p) => !isDefaultProfileId(p.id));
  return [...defaults, ...users];
}

/**
 * Normalize one persisted profile to the current shape.
 *
 * v3 added `scope`. Existing profiles are backfilled to `local`, never
 * `workspace`: a user's saved styles are theirs until they say otherwise, and
 * an upgrade that silently uploaded them to whatever workspace happened to be
 * connected would be a privacy surprise, not a feature. Promotion is an
 * explicit act in the UI.
 *
 * Also drops the v2-era `ownerId` / `ownerLocked` fields — declared for a
 * "Phase 14.1 relay mode" ownership model that never shipped and never had a
 * single reader. `scope` is the concept that actually answers that question
 * now, and keeping the dead pair beside it would leave the next reader guessing
 * which one is load-bearing.
 */
function normalizeProfile(raw: unknown): StyleProfile | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as Partial<StyleProfile> & Record<string, unknown>;
  if (typeof p.id !== 'string' || typeof p.name !== 'string') return null;
  if (!p.properties || typeof p.properties !== 'object') return null;
  return {
    id: p.id,
    name: p.name,
    properties: p.properties,
    createdAt: typeof p.createdAt === 'number' ? p.createdAt : 0,
    favorite: p.favorite === true,
    scope: p.scope === 'workspace' ? 'workspace' : 'local',
    ...(Array.isArray(p.collectionIds) && p.collectionIds.length > 0
      ? { collectionIds: p.collectionIds.filter((c): c is string => typeof c === 'string') }
      : {}),
  };
}

/**
 * Migrate persisted style-profile state to the current persisted shape (user
 * profiles + favorite overlay). v1 baked the built-ins into the array; strip
 * them, lifting any favorited built-ins into the overlay. v3 adds `scope` (see
 * {@link normalizeProfile}). Idempotent — running it on an already-current blob
 * is a no-op beyond defensive normalization.
 */
export function migrateStyleProfiles(persisted: unknown, version: number): PersistedStyleProfiles {
  const prev = (persisted ?? {}) as Partial<PersistedStyleProfiles>;
  const all = Array.isArray(prev.profiles) ? prev.profiles : [];
  const userProfiles = all
    .filter((p) => !isDefaultProfileId((p as StyleProfile | undefined)?.id ?? ''))
    .map(normalizeProfile)
    .filter((p): p is StyleProfile => p !== null);
  if (version < 2) {
    const favoriteDefaultIds = all
      .filter((p) => isDefaultProfileId(p.id) && p.favorite)
      .map((p) => p.id);
    return { profiles: userProfiles, favoriteDefaultIds };
  }
  return {
    profiles: userProfiles,
    favoriteDefaultIds: Array.isArray(prev.favoriteDefaultIds) ? prev.favoriteDefaultIds : [],
  };
}

const personalOf = (profiles: StyleProfile[] = []) => profiles.filter((p) => p.scope !== 'workspace');

/** These personal profiles beside our workspace's, which are each tab's own: another can be in another workspace. */
function withOurWorkspace(personal: StyleProfile[], ours: StyleProfile[]): StyleProfile[] {
  const workspace = ours.filter((p) => p.scope === 'workspace');
  // One that this tab moved to the workspace is no longer personal.
  const moved = new Set(workspace.map((p) => p.id));
  return [...personal.filter((p) => !moved.has(p.id)), ...workspace];
}

const sharedProfiles = sharedBetweenTabs<PersistedStyleProfiles>('docushark-style-profiles', {
  merge: (base, theirs, ours) => ({
    profiles: withOurWorkspace(
      mergeChanges(personalOf(base.profiles), personalOf(theirs.profiles), personalOf(ours.profiles)),
      ours.profiles,
    ),
    favoriteDefaultIds: mergeChanges(base.favoriteDefaultIds, theirs.favoriteDefaultIds, ours.favoriteDefaultIds),
    recentProfileIds: mergeChanges(base.recentProfileIds ?? [], theirs.recentProfileIds ?? [], ours.recentProfileIds ?? []),
  }),
});

/**
 * Style profile store for managing reusable style presets.
 * Persisted to localStorage.
 */
export const useStyleProfileStore = create<StyleProfileState & StyleProfileActions>()(
  persist(
    (set, get) => ({
      profiles: seedProfiles([], []),
      favoriteDefaultIds: [],
      recentProfileIds: [],

      addProfile: (
        name: string,
        properties: StyleProfileProperties,
        scope: StyleProfileScope = 'local',
      ) => {
        const profile: StyleProfile = {
          id: nanoid(),
          name,
          properties,
          createdAt: Date.now(),
          favorite: false,
          scope,
        };

        set((state) => ({
          profiles: [...state.profiles, profile],
        }));

        return profile;
      },

      setProfileScope: (id: string, scope: StyleProfileScope) => {
        if (isDefaultProfileId(id)) return; // built-ins are seeded everywhere
        set((state) => ({
          profiles: state.profiles.map((p) => {
            if (p.id !== id) return p;
            if (scope === 'workspace') return { ...p, scope };
            // Demoting: drop workspace-only collection tags with the scope.
            const { collectionIds: _dropped, ...rest } = p;
            return { ...rest, scope };
          }),
        }));
      },

      setProfileCollections: (id: string, collectionIds: string[]) => {
        if (isDefaultProfileId(id)) return;
        set((state) => ({
          profiles: state.profiles.map((p) => {
            if (p.id !== id) return p;
            if (collectionIds.length === 0) {
              const { collectionIds: _cleared, ...rest } = p;
              return rest;
            }
            return { ...p, collectionIds };
          }),
        }));
      },

      hydrateWorkspaceProfiles: (incoming: StyleProfile[]) => {
        set((state) => ({
          profiles: [
            ...state.profiles.filter((p) => p.scope !== 'workspace'),
            ...incoming.filter((p) => !isDefaultProfileId(p.id)),
          ],
        }));
      },

      dropWorkspaceProfiles: () => {
        set((state) => ({
          profiles: state.profiles.filter((p) => p.scope !== 'workspace'),
        }));
      },

      updateProfile: (id: string, updates: Partial<Omit<StyleProfile, 'id' | 'createdAt'>>) => {
        // Built-in defaults are immutable (seeded from code) — never let Update /
        // merge / Reset rewrite them.
        if (isDefaultProfileId(id)) return;

        set((state) => ({
          profiles: state.profiles.map((p) =>
            p.id === id ? { ...p, ...updates } : p
          ),
        }));
      },

      deleteProfile: (id: string) => {
        // Don't allow deleting default profiles
        if (isDefaultProfileId(id)) return;

        set((state) => ({
          profiles: state.profiles.filter((p) => p.id !== id),
        }));
      },

      renameProfile: (id: string, name: string) => {
        // Don't allow renaming default profiles
        if (isDefaultProfileId(id)) return;

        set((state) => ({
          profiles: state.profiles.map((p) =>
            p.id === id ? { ...p, name } : p
          ),
        }));
      },

      noteProfileUsed: (id: string) => {
        const others = get().recentProfileIds.filter((recent) => recent !== id);
        set({ recentProfileIds: [id, ...others].slice(0, 8) });
      },

      toggleFavorite: (id: string) => {
        if (isDefaultProfileId(id)) {
          // Favorite is the only allowed mutation on a built-in; track it in the
          // persisted overlay rather than mutating the (non-persisted) default.
          set((state) => {
            const isFav = state.favoriteDefaultIds.includes(id);
            const favoriteDefaultIds = isFav
              ? state.favoriteDefaultIds.filter((x) => x !== id)
              : [...state.favoriteDefaultIds, id];
            return {
              favoriteDefaultIds,
              profiles: state.profiles.map((p) =>
                p.id === id ? { ...p, favorite: !isFav } : p
              ),
            };
          });
          return;
        }

        set((state) => ({
          profiles: state.profiles.map((p) =>
            p.id === id ? { ...p, favorite: !p.favorite } : p
          ),
        }));
      },

      getProfile: (id: string) => {
        return get().profiles.find((p) => p.id === id);
      },

      clearProfiles: () => {
        // Drop user profiles + the favorite overlay; reseed canonical built-ins.
        set({ profiles: seedProfiles([], []), favoriteDefaultIds: [], recentProfileIds: [] });
      },

      getSortedProfiles: () => {
        const profiles = get().profiles;
        // Sort: favorites first (alphabetically), then non-favorites (alphabetically)
        return [...profiles].sort((a, b) => {
          if (a.favorite && !b.favorite) return -1;
          if (!a.favorite && b.favorite) return 1;
          return a.name.localeCompare(b.name);
        });
      },
    }),
    {
      name: 'docushark-style-profiles',
      version: 3,
      storage: sharedProfiles.storage,
      // Persist only user profiles + the default-favorite overlay; built-ins are
      // seeded from code at runtime (see merge) so they never drift or get
      // clobbered by a stale persisted copy.
      partialize: (state): PersistedStyleProfiles => ({
        profiles: state.profiles.filter((p) => !isDefaultProfileId(p.id)),
        favoriteDefaultIds: state.favoriteDefaultIds,
        recentProfileIds: state.recentProfileIds,
      }),
      migrate: (persisted, version): PersistedStyleProfiles => migrateStyleProfiles(persisted, version),
      merge: (persisted, current) => {
        const prev = (persisted ?? {}) as Partial<PersistedStyleProfiles>;
        const favoriteDefaultIds = Array.isArray(prev.favoriteDefaultIds) ? prev.favoriteDefaultIds : [];
        const userProfiles = Array.isArray(prev.profiles) ? prev.profiles : [];
        return {
          ...current,
          favoriteDefaultIds,
          profiles: seedProfiles(userProfiles, favoriteDefaultIds),
          recentProfileIds: Array.isArray(prev.recentProfileIds) ? prev.recentProfileIds : [],
        };
      },
    }
  )
);

sharedProfiles.follow(useStyleProfileStore, ({ profiles, favoriteDefaultIds, recentProfileIds }, state) => ({
  profiles: seedProfiles(withOurWorkspace(personalOf(profiles), state.profiles), favoriteDefaultIds),
  favoriteDefaultIds,
  recentProfileIds: recentProfileIds ?? [],
}));

/**
 * Options for extracting style properties from a shape.
 */
export interface ExtractStyleOptions {
  /** Include icon properties (iconId, iconSize, iconPadding, iconColor, iconPosition) */
  includeIconStyle?: boolean;
  /** Include label properties (labelFontSize, labelColor) */
  includeLabelStyle?: boolean;
}

/**
 * Default options for extractStyleFromShape.
 */
const DEFAULT_EXTRACT_OPTIONS: ExtractStyleOptions = {
  includeIconStyle: true,
  includeLabelStyle: true,
};

/**
 * Extract style properties from a shape for creating a profile.
 *
 * Dispatches to the per-shape adapter (the facets that apply to `shape.type`):
 * universal fill/stroke/strokeWidth/opacity are always present, and each facet
 * layers on the type-specific fields it owns. See `./styleProfile`.
 *
 * @param shape - The shape to extract styles from
 * @param options - Options for what to include (default: include all)
 */
export function extractStyleFromShape(shape: BaseShape, options?: ExtractStyleOptions): StyleProfileProperties {
  const opts: ResolvedExtractOptions = {
    includeIconStyle: options?.includeIconStyle ?? DEFAULT_EXTRACT_OPTIONS.includeIconStyle ?? true,
    includeLabelStyle: options?.includeLabelStyle ?? DEFAULT_EXTRACT_OPTIONS.includeLabelStyle ?? true,
  };

  // Seed the four universal (required) fields so the return type is satisfied
  // even before facets run; the universal facet re-affirms the same values.
  const properties: StyleProfileProperties = {
    fill: shape.fill ?? null,
    stroke: shape.stroke ?? null,
    strokeWidth: shape.strokeWidth ?? 2,
    opacity: shape.opacity ?? 1,
  };

  for (const facet of resolveStyleAdapter(shape.type)) {
    Object.assign(properties, facet.extract(shape, opts));
  }

  return properties;
}

/**
 * Translate a profile into the concrete field updates to apply to a shape.
 *
 * Dispatches to the per-shape adapter. The result is a `Partial<Shape>`-shaped
 * update (it includes an already-merged `customProperties` object for ERD
 * entities), so callers hand it straight to `updateShape(id, updates)` with no
 * shape-type special-casing.
 *
 * This is also the primitive a future "Dynamic Style Profiles" `styleProfileRef`
 * would call to resolve/merge a referenced profile onto a shape.
 *
 * Note: the second parameter is the **shape** (not just its type) because the
 * ERD facet needs the existing `customProperties` to merge rather than clobber.
 */
export function getProfileUpdates(profile: StyleProfile, shape: BaseShape): ShapeStyleUpdate {
  const updates: ShapeStyleUpdate = {};
  for (const facet of resolveStyleAdapter(shape.type)) {
    Object.assign(updates, facet.apply(profile.properties, shape));
  }
  return updates;
}

const CUSTOM_PREFIX = 'customProperties.';
const differs = (a: unknown, b: unknown) => a !== b && JSON.stringify(a) !== JSON.stringify(b);

/**
 * The properties where a shape differs from what a profile would make it (DSK-224).
 * Style fields kept among a shape's custom data are named one by one, as the panel
 * names them: `customProperties.headerBackground`.
 */
export function profileDepartures(profile: StyleProfile, shape: BaseShape): string[] {
  const current = shape as unknown as Record<string, unknown>;
  return Object.entries(getProfileUpdates(profile, shape)).flatMap(([key, value]) => {
    if (key !== 'customProperties') return differs(current[key], value) ? [key] : [];
    const data = (current[key] ?? {}) as Record<string, unknown>;
    return Object.entries(value as Record<string, unknown>)
      .filter(([field, fieldValue]) => differs(data[field], fieldValue))
      .map(([field]) => `${CUSTOM_PREFIX}${field}`);
  });
}

/** What returns one property, named as `profileDepartures` names it, to a profile's value. */
export function getProfilePropertyUpdate(profile: StyleProfile, shape: BaseShape, name: string): ShapeStyleUpdate {
  const updates = getProfileUpdates(profile, shape) as Record<string, unknown>;
  if (!name.startsWith(CUSTOM_PREFIX)) return name in updates ? ({ [name]: updates[name] } as ShapeStyleUpdate) : {};
  const field = name.slice(CUSTOM_PREFIX.length);
  const target = updates['customProperties'] as Record<string, unknown> | undefined;
  if (!target || !(field in target)) return {};
  const data = (shape as unknown as Record<string, unknown>)['customProperties'] as Record<string, unknown> | undefined;
  return { customProperties: { ...data, [field]: target[field] } } as ShapeStyleUpdate;
}

/** Whether a shape looks like a profile: applying it would change nothing. */
export function shapeMatchesProfile(profile: StyleProfile, shape: BaseShape): boolean {
  return profileDepartures(profile, shape).length === 0;
}

/**
 * The profile a selection goes with, and the properties where it differs from it
 * (DSK-224). A shape goes with the profile it was linked to when one was applied. A
 * link to a profile this client doesn't have (a collaborator's own, or one since
 * deleted) counts for nothing. Without a link, a shape goes with a profile it looks
 * like: the first of `candidates`, so a hidden profile can be linked but not guessed.
 * Shapes going different ways have no profile between them.
 */
export function resolveSelectionStyle(
  shapes: BaseShape[],
  profiles: StyleProfile[],
  candidates: StyleProfile[] = profiles,
): { profile: StyleProfile | null; departures: string[] } {
  const linkOf = (shape: BaseShape) =>
    shape.styleProfileId ? profiles.find((candidate) => candidate.id === shape.styleProfileId) : undefined;
  const linked = shapes.map(linkOf).find((candidate) => candidate !== undefined);
  const profile =
    linked ??
    (shapes.length > 0
      ? candidates.find((candidate) => shapes.every((shape) => shapeMatchesProfile(candidate, shape)))
      : undefined);
  if (!profile) return { profile: null, departures: [] };

  const together = shapes.every((shape) => {
    const link = linkOf(shape);
    return link ? link.id === profile.id : shapeMatchesProfile(profile, shape);
  });
  if (!together) return { profile: null, departures: [] };
  return { profile, departures: Array.from(new Set(shapes.flatMap((shape) => profileDepartures(profile, shape)))) };
}

/**
 * Get human-readable list of properties that apply to a shape type.
 * Useful for UI to show what a profile will change.
 */
export function getApplicablePropertyNames(shapeType: string): string[] {
  return resolveStyleAdapter(shapeType).flatMap((facet) => [...facet.names]);
}

/**
 * Non-destructively merge freshly-extracted style into a profile's existing
 * properties — the "master memory" union.
 *
 * Keys absent from `incoming` are preserved from `existing`, so saving a shape
 * that lacks a field (e.g. a file has no `cornerRadius`) never deletes another
 * shape's saved value. This relies on `extractStyleFromShape` only emitting keys
 * the shape actually has, which is what makes a plain union correct: across shape
 * families there are no semantic collisions, and `getProfileUpdates` gates apply
 * per shape, so a unioned profile hands each shape back only its own fields.
 */
export function mergeProfileProperties(
  existing: StyleProfileProperties,
  incoming: StyleProfileProperties
): StyleProfileProperties {
  return { ...existing, ...incoming };
}
