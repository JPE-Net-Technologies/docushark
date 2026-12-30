/**
 * Relay REST client.
 *
 * Talks to the standalone docushark-relay binary's HTTP API. Since the
 * relay became a pure OIDC resource server (JP-77) it no longer mints
 * tokens — auth is a Bearer relay app token obtained out-of-band via the
 * Cloud sign-in flow (`cloudAuth.ts`). This client only carries that
 * token; there is no register/login/password surface anymore.
 *
 *   GET    /api/docs            Bearer
 *   GET    /api/docs/:id        Bearer
 *   PUT    /api/docs/:id        Bearer + body
 *   DELETE /api/docs/:id        Bearer
 *   POST   /api/docs/:id/share  Bearer + body
 *   POST   /api/blobs/:hash     Bearer + body
 *   GET    /api/blobs/:hash     Bearer
 *   HEAD   /api/blobs/:hash     Bearer
 *   GET    /api/v1/style-profiles  Bearer
 *   PUT    /api/v1/style-profiles  Bearer + body
 */

import type { DiagramDocument, DocumentMetadata } from '../types/Document';
import type { BlobUploadMint } from '../collaboration/BlobSyncService';
import type { StyleProfileProperties } from '../store/styleProfile/types';

/**
 * Default per-request timeout. Bounds a stalled connection so a hung request
 * surfaces as a (retryable) error instead of leaving a relay-doc save stuck
 * "syncing" forever (JP-127). Generous — it's a hang ceiling, not a perf SLA.
 */
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;

/**
 * Longer ceiling for blob transfers, which move large bodies (up to the relay
 * blob cap). `fetch` exposes no upload progress, so this is a total-time bound,
 * not an idle timeout; an aborted upload is queued (once) by the save layer.
 * Generous so a legitimately slow link finishing a large upload isn't killed
 * mid-flight and re-sent — ~150 MiB completes above ~260 KB/s within this bound
 * (JP-127). A 504 from this timeout is *not* retried in-loop (see
 * `BlobSyncService.shouldRetry`).
 */
const BLOB_TRANSFER_TIMEOUT_MS = 600_000;

// ============ Types ============

/**
 * Thrown for any non-2xx response. Carries the HTTP status and the
 * server-provided error string when available.
 */
export class RelayError extends Error {
  constructor(
    public readonly status: number,
    public readonly url: string,
    public override readonly message: string,
    /**
     * The parsed JSON error body, when the response carried one (JP-464).
     * Structured refusals (`PUBLISH_TOO_LARGE` with `sizeBytes`/`maxBytes`,
     * `DOC_TOO_LARGE`) put their numbers here so callers render the server's
     * configured values instead of hardcoding a copy.
     */
    public readonly body?: unknown,
  ) {
    super(message);
    this.name = 'RelayError';
  }

  /**
   * True when the *session* is the problem (401) — the caller may want to
   * re-authenticate.
   *
   * JP-459: 403 was folded in here and is deliberately no longer. The two mean
   * different things and want opposite responses: 401 says "this token is no
   * good", 403 says "this token is fine, this *document* isn't yours". Treating
   * a per-document denial as a session failure tears down a working session —
   * the same shape as the JP-396 cold-relay bug, where a transient 401 stranded
   * a perfectly good sign-in.
   */
  get isAuthError(): boolean {
    return this.status === 401;
  }

  /** True when this specific resource is denied, but the session is valid. */
  get isForbidden(): boolean {
    return this.status === 403;
  }
}

/**
 * JP-396: a 401 whose body says the relay couldn't *validate* the token right
 * now — its JWKS cache isn't populated yet on a cold or just-redeployed pod
 * (`jwks unavailable (fail-open grace expired)`) — rather than the token being
 * genuinely rejected. This is **transient**: the *same* token succeeds once the
 * relay warms, so callers must NOT tear down the signed-in session or prompt a
 * re-sign-in over it (that stranded a perfectly good session on every PWA
 * cold-start against a cold prod relay). A genuine rejection (expired/bad
 * signature/issuer/audience/region/workspace mismatch) is not matched here and
 * keeps its normal sign-out behavior. (JP-397 will also have the relay return
 * 503 for this, making it unambiguous at the status-code level.)
 */
export function isTransientAuthFailure(message: string): boolean {
  const m = message.toLowerCase();
  return m.includes('jwks unavailable') || m.includes('fail-open');
}

/**
 * Thrown by `saveDocument` when the caller's `expectedVersion` no
 * longer matches the server-side version. Carries `currentVersion` so
 * the caller can refetch, rebase, and retry.
 */
export class VersionConflictError extends RelayError {
  constructor(
    url: string,
    public readonly currentVersion: number,
  ) {
    super(409, url, `Version conflict: server has v${currentVersion}`);
    this.name = 'VersionConflictError';
  }
}

/**
 * Share entry as carried on the wire by `POST /api/docs/:id/share`.
 * Mirrors the relay's `ShareEntry` struct (`relay/src/server/protocol.rs`).
 */
export interface RelayShareEntry {
  userId: string;
  userName: string;
  /** `"viewer" | "editor" | "none"` — `"none"` revokes access. */
  permission: string;
}

/**
 * Collection definition as carried on the wire by `GET`/`PUT /api/collections`.
 * Mirrors the relay's `CollectionDef` struct (`relay/src/server/documents.rs`).
 * Membership is NOT here — it rides the per-document `collectionId` field.
 */
export interface RelayCollectionDef {
  id: string;
  name: string;
  color?: string;
  order: number;
}

/**
 * A saved style profile as carried by `GET`/`PUT /api/v1/style-profiles`.
 * Mirrors the relay's `StyleProfileDef` (`relay/src/server/style_profiles.rs`).
 *
 * `properties` is deliberately opaque on the wire — the relay stores the bag
 * verbatim and never interprets it, so adding a style facet in the editor needs
 * no relay change. It is typed as `StyleProfileProperties` here because this
 * side *is* the owner of that shape.
 */
export interface RelayStyleProfileDef {
  id: string;
  name: string;
  properties: StyleProfileProperties;
  createdAt: number;
  favorite?: boolean;
  /** Collections this profile is scoped to. Empty/absent = workspace-wide. */
  collectionIds?: string[];
}

/**
 * Caller's own workspace usage + effective limits, from `GET /api/v1/usage`.
 * `null` quota/limit means unlimited. Counts only — no doc ids or content.
 */
export interface RelayUsage {
  /** Combined storage: document + file + configuration bytes (the metered total). */
  storageBytes: number;
  storageQuota: number | null;
  /** Document share of `storageBytes`. Absent on pre-JP-443 relays. */
  docBytes?: number;
  /** File (blob) share of `storageBytes`. Absent on pre-JP-443 relays. */
  blobBytes?: number;
  /**
   * Labeled-configuration share of `storageBytes` — the workspace's style
   * profiles (JP-301). Absent on relays that predate the registry, which is why
   * every consumer must treat the shares as optional and fall back to the
   * headline number rather than assuming they sum.
   */
  configBytes?: number;
  /** Per-document size ceiling; `null` = none. Absent on pre-JP-443 relays. */
  maxDocBytes?: number | null;
  activeEditors: number;
  editorLimit: number | null;
}

/**
 * One document recovery point (JP-180/JP-183) — a relay-captured backup of a
 * document's state, addressable for preview/download/restore. Metadata only.
 */
export interface RelayRecoveryPoint {
  /** Opaque id (`<createdAtMs>-v<serverVersion>`). */
  id: string;
  /** Wall-clock millis when the backup was captured. */
  createdAt: number;
  /** The document `serverVersion` the backup carried. */
  serverVersion: number;
  /** On-disk size of the backup (a rough content-size proxy). */
  sizeBytes: number;
}

/** A document's recovery points, and how its relay restores one (DSK-43). */
export interface RecoveryListing {
  /** Newest first. */
  points: RelayRecoveryPoint[];
  /**
   * True when the relay restores a version into the same document, as ordinary
   * edits (DSK-43). Older relays leave the flag out: they restore a version as
   * a new document that retires this one (JP-183, JP-375).
   */
  restoreInPlace: boolean;
}

/** Relay ack for `POST /api/docs/:id/publish` (JP-464). The object keys are
 *  handed verbatim to the control plane's share-link row — this client never
 *  interprets them. `null` keys = filesystem-backend relay (self-host). */
export interface RelayPublishAck {
  success: boolean;
  artifactKey: string | null;
  manifestKey: string | null;
  bytes: number;
  publishedAt: number;
}

/** Relay ack for a recovery restore (JP-183). JP-470 adds the publish-carry
 *  report: when the retired source was published, the relay moved the FROZEN
 *  artifact to `newDocId` and returns the new object keys (`null` keys =
 *  filesystem-backend relay, mirroring `RelayPublishAck`).
 *
 *  A relay that restores in place (DSK-43) answers with the document's own id
 *  as `newDocId`. When the document is published it still reports
 *  `publishCarried` with the current keys, for older editors: they revoke the
 *  share link whenever nothing was carried. */
export interface RestoreRecoveryAck {
  newDocId: string;
  serverVersion: number;
  publishCarried?: boolean;
  publishArtifactKey?: string | null;
  publishManifestKey?: string | null;
  publishBytes?: number;
}

/** Relay publish state for a document (JP-464). `maxBytes` is the configured
 *  artifact ceiling (`null` = no ceiling) — the single home of that number;
 *  clients render it and never hardcode a cap. */
export interface RelayPublishStatus {
  published: boolean;
  publishedAt?: number;
  bytes?: number;
  /** The source has changed since publishing (timestamp comparison). */
  stale: boolean;
  maxBytes: number | null;
}

// ============ Client ============

export interface RelayClientOptions {
  /** Origin of the relay, e.g. `http://localhost:9876`. No trailing slash. */
  baseUrl: string;
  /**
   * JWT token returned by `login()`, or how to find the one to use now. Optional
   * — calls that need it will fail with 401 if missing.
   */
  token?: string | (() => string | undefined);
  /**
   * Override `fetch` for testing or for environments where the global
   * `fetch` isn't appropriate. Defaults to `globalThis.fetch`.
   */
  fetchImpl?: typeof fetch;
  /**
   * Invoked when an authenticated request returns 401. Use to drop the
   * cached JWT and surface the login UI. Not called for unauthenticated
   * 401s (e.g. a failed `login()` — that already throws RelayError).
   */
  onUnauthorized?: () => void;
  /**
   * Per-request timeout in ms (default 120 000). `0` disables the timeout.
   * Blob transfers use a longer internal ceiling regardless.
   */
  requestTimeoutMs?: number;
}

export class RelayClient {
  private baseUrl: string;
  private token: string | (() => string | undefined) | undefined;
  private fetchImpl: typeof fetch;
  private onUnauthorized: (() => void) | undefined;
  private requestTimeoutMs: number;

  constructor(opts: RelayClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    if (opts.token !== undefined) {
      this.token = opts.token;
    }
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.onUnauthorized = opts.onUnauthorized;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  /** Update the bearer token after a fresh login. Pass undefined to log out. */
  setToken(token: string | undefined): void {
    this.token = token;
  }

  /** Current bearer token (or undefined if unauthenticated). */
  getToken(): string | undefined {
    return typeof this.token === 'function' ? this.token() : this.token;
  }

  /** Register/replace the 401 handler; pass undefined to remove. */
  setOnUnauthorized(handler: (() => void) | undefined): void {
    this.onUnauthorized = handler;
  }

  // ============ Documents ============

  async listDocuments(): Promise<{ documents: DocumentMetadata[] }> {
    return this.requestJson('GET', '/api/docs', { auth: true });
  }

  /** Caller's own workspace usage + effective limits (`GET /api/v1/usage`). */
  async getUsage(): Promise<RelayUsage> {
    return this.requestJson('GET', '/api/v1/usage', { auth: true });
  }

  async getDocument(docId: string): Promise<DiagramDocument> {
    return this.requestJson('GET', `/api/docs/${encodeURIComponent(docId)}`, { auth: true });
  }

  async saveDocument(
    docId: string,
    document: DiagramDocument,
    expectedVersion?: number,
    overrideTombstone?: boolean,
  ): Promise<{ success: boolean; newVersion: number }> {
    // JP-375: `overrideTombstone` deliberately resurrects a deleted id (relay
    // refuses a blind re-create with 410); Owner/admin-gated server-side.
    const params = new URLSearchParams();
    if (expectedVersion !== undefined) {
      params.set('expectedVersion', String(expectedVersion));
    }
    if (overrideTombstone) {
      params.set('overrideTombstone', 'true');
    }
    const qs = params.toString();
    const path = qs
      ? `/api/docs/${encodeURIComponent(docId)}?${qs}`
      : `/api/docs/${encodeURIComponent(docId)}`;
    return this.requestJson('PUT', path, {
      auth: true,
      body: document,
    });
  }

  async deleteDocument(docId: string): Promise<{ success: boolean }> {
    return this.requestJson('DELETE', `/api/docs/${encodeURIComponent(docId)}`, { auth: true });
  }

  /**
   * Capture a recovery point NOW (JP-428) — the Version History panel calls
   * this on open so the timeline leads with current state. The relay flushes
   * a resident doc first and dedupes byte-identical state (`captured: false`).
   */
  async captureRecoveryPoint(docId: string): Promise<{ captured: boolean }> {
    return this.requestJson(
      'POST',
      `/api/docs/${encodeURIComponent(docId)}/recovery/capture`,
      { auth: true },
    );
  }

  /**
   * List a document's recovery points (JP-183), newest first, with how this
   * relay restores one (DSK-43). Only a literal `restoreInPlace: true` counts:
   * an older relay leaves the field out.
   */
  async listRecovery(docId: string): Promise<RecoveryListing> {
    const { recoveryPoints, restoreInPlace } = await this.requestJson<{
      recoveryPoints?: RelayRecoveryPoint[];
      restoreInPlace?: unknown;
    }>('GET', `/api/docs/${encodeURIComponent(docId)}/recovery`, { auth: true });
    return { points: recoveryPoints ?? [], restoreInPlace: restoreInPlace === true };
  }

  /**
   * Fetch a recovery point's content as a document (JP-183), **without**
   * mutating live state — backs "download to local".
   */
  async getRecoveryPointContent(docId: string, pointId: string): Promise<DiagramDocument> {
    return this.requestJson(
      'GET',
      `/api/docs/${encodeURIComponent(docId)}/recovery/${encodeURIComponent(pointId)}`,
      { auth: true },
    );
  }

  /**
   * Restore a recovery point (JP-183). Older relays write it as a NEW document
   * and tombstone the source id, returning the new doc id. A relay that
   * restores in place (DSK-43, `RecoveryListing.restoreInPlace`) writes it into
   * the same document and returns that document's own id.
   *
   * JP-470: when the source was published, the relay carries the FROZEN
   * artifact to the new id and reports the carry here — `publishCarried` plus
   * the new object keys — so the editor can move the share row to the
   * successor (`repointShareLink`). `publishCarried: false` means the source
   * either wasn't published or its publication could not be carried; the
   * relay has torn the old artifact down either way.
   */
  async restoreRecoveryPoint(
    docId: string,
    pointId: string,
  ): Promise<RestoreRecoveryAck> {
    return this.requestJson(
      'POST',
      `/api/docs/${encodeURIComponent(docId)}/recovery/${encodeURIComponent(pointId)}/restore`,
      { auth: true },
    );
  }

  /**
   * JP-422: fetch a document's authoritative binary Y.Doc sidecar (the relay's
   * exact CRDT state — every shared type, with identity) as raw bytes. Seeding
   * these into the client's local Y.Doc lets a prefetched doc be opened + edited
   * offline and dedupe on reconnect (the bytes ARE the relay's lineage). Returns
   * null when the relay has no sidecar (404) or binary persistence is off — the
   * caller then keeps the read-only JSON view, no error.
   */
  async getYdoc(docId: string): Promise<Uint8Array | null> {
    try {
      const res = await this.requestRaw(
        'GET',
        `/api/docs/${encodeURIComponent(docId)}/ydoc`,
      );
      const buf = await res.arrayBuffer();
      return new Uint8Array(buf);
    } catch (e) {
      if (e instanceof RelayError && e.status === 404) return null;
      throw e;
    }
  }

  async updateDocumentShares(
    docId: string,
    shares: RelayShareEntry[],
  ): Promise<{ success: boolean }> {
    return this.requestJson('POST', `/api/docs/${encodeURIComponent(docId)}/share`, {
      auth: true,
      body: { shares },
    });
  }

  /**
   * Write the document's public projection artifact (JP-464). Owner-only;
   * the relay flushes live CRDT state first, so the snapshot reflects "now".
   * 413 (`PUBLISH_TOO_LARGE`, cap echoed) and 507 map to RelayError codes the
   * publish flow renders verbatim.
   */
  async publishDocument(docId: string): Promise<RelayPublishAck> {
    return this.requestJson('POST', `/api/docs/${encodeURIComponent(docId)}/publish`, {
      auth: true,
    });
  }

  /** Remove the public projection (idempotent — `removed:false` when none). */
  async unpublishDocument(docId: string): Promise<{ success: boolean; removed: boolean }> {
    return this.requestJson('DELETE', `/api/docs/${encodeURIComponent(docId)}/publish`, {
      auth: true,
    });
  }

  /** Publish state for a document — read-scoped, carries the configured cap. */
  async getPublishStatus(docId: string): Promise<RelayPublishStatus> {
    return this.requestJson('GET', `/api/docs/${encodeURIComponent(docId)}/publish`, {
      auth: true,
    });
  }

  async transferDocumentOwnership(
    docId: string,
    newOwnerId: string,
    newOwnerName: string,
  ): Promise<{ success: boolean }> {
    return this.requestJson('POST', `/api/docs/${encodeURIComponent(docId)}/transfer`, {
      auth: true,
      body: { newOwnerId, newOwnerName },
    });
  }

  // ============ Collections (JP-159) ============

  /**
   * The connected workspace's collection definitions (`GET /api/collections`).
   * `version` is the registry version for the optimistic-concurrency handshake
   * (JP-424); absent when talking to a pre-JP-424 relay.
   */
  async getCollections(): Promise<{ collections: RelayCollectionDef[]; version?: number }> {
    return this.requestJson('GET', '/api/collections', { auth: true });
  }

  /**
   * Replace the connected workspace's collection definitions wholesale
   * (`PUT /api/collections`). The relay scopes this to the token's workspace;
   * callers must pass that workspace's full set (read-modify-write), never a
   * cross-workspace union of the client's global store. When `expectedVersion`
   * is provided the write is conditional — a mismatch rejects with a typed
   * `VersionConflictError` (JP-424); omitted, it's the legacy blind replace.
   */
  async setCollections(
    collections: RelayCollectionDef[],
    expectedVersion?: number,
  ): Promise<{ success: boolean }> {
    return this.requestJson('PUT', '/api/collections', {
      auth: true,
      body: {
        collections,
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      },
    });
  }

  // ============ Style profiles (JP-301) ============

  /**
   * The connected workspace's saved style profiles
   * (`GET /api/v1/style-profiles`). `version` is the registry version for the
   * optimistic-concurrency handshake; absent on a relay without the registry.
   */
  async getStyleProfiles(): Promise<{ profiles: RelayStyleProfileDef[]; version?: number }> {
    return this.requestJson('GET', '/api/v1/style-profiles', { auth: true });
  }

  /**
   * Replace the connected workspace's style profiles wholesale
   * (`PUT /api/v1/style-profiles`). Scoped by the relay to the token's
   * workspace, so callers must pass that workspace's full set
   * (read-modify-write) — never the client's global store, which spans local
   * and other workspaces' profiles. When `expectedVersion` is provided the
   * write is conditional and a mismatch rejects with `VersionConflictError`.
   *
   * The registry is metered storage: a write that would exceed the workspace
   * quota rejects with a 507 (surfaced as a `RelayError`), so callers must be
   * prepared for a save to be refused rather than assuming success.
   */
  async setStyleProfiles(
    profiles: RelayStyleProfileDef[],
    expectedVersion?: number,
  ): Promise<{ success: boolean }> {
    return this.requestJson('PUT', '/api/v1/style-profiles', {
      auth: true,
      body: {
        profiles,
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      },
    });
  }

  /** Set (or clear, with `null`) a document's collection membership. */
  async setDocumentCollection(
    docId: string,
    collectionId: string | null,
  ): Promise<{ success: boolean }> {
    return this.requestJson('PUT', `/api/docs/${encodeURIComponent(docId)}/collection`, {
      auth: true,
      body: { collectionId },
    });
  }

  /** Change a document's name, its tags or both, and nothing else (DSK-316). */
  async setDocumentDetails(
    docId: string,
    details: { name?: string; tags?: string[] },
  ): Promise<{ success: boolean }> {
    return this.requestJson('PUT', `/api/docs/${encodeURIComponent(docId)}/details`, {
      auth: true,
      body: details,
    });
  }

  // ============ Blobs ============

  async uploadBlob(hash: string, data: Uint8Array): Promise<void> {
    // Copy into a fresh ArrayBuffer so the body is unambiguously BodyInit
    // (strict TS lib defs don't accept `Uint8Array<ArrayBufferLike>` for
    // either BlobPart or BodyInit directly).
    const buffer = new ArrayBuffer(data.byteLength);
    new Uint8Array(buffer).set(data);
    await this.requestRaw('POST', `/api/blobs/${encodeURIComponent(hash)}`, {
      body: buffer,
      contentType: 'application/octet-stream',
      timeoutMs: BLOB_TRANSFER_TIMEOUT_MS,
    });
  }

  async downloadBlob(hash: string): Promise<Uint8Array> {
    const mint = await this.mintBlobGetUrl(hash);
    if (mint.kind === 'presigned') {
      // Fetch the bytes straight from object storage. No `Authorization` (the URL
      // self-authenticates via its query string) and no extra headers, so the
      // browser issues a CORS "simple" GET with a real `Origin` — which the
      // relay's 302-redirect path could not (a followed cross-origin redirect
      // sends `Origin: null`, rejected by R2 CORS).
      const res = await this.fetchWithTimeout(
        mint.url,
        { method: 'GET' },
        BLOB_TRANSFER_TIMEOUT_MS,
      );
      if (!res.ok) {
        throw await buildRelayError(res, mint.url);
      }
      return new Uint8Array(await res.arrayBuffer());
    }
    // Filesystem backend (no presign): proxy the bytes through the relay.
    const res = await this.requestRaw('GET', `/api/blobs/${encodeURIComponent(hash)}`, {
      timeoutMs: BLOB_TRANSFER_TIMEOUT_MS,
    });
    return new Uint8Array(await res.arrayBuffer());
  }

  /**
   * Request a presigned GET so blob bytes download directly from object storage
   * (`POST /api/v1/blobs/:hash/download-url`). Returns `presigned` (fetch the URL
   * directly) or `unsupported` (filesystem backend — `downloadBlob` proxies the
   * GET instead). Mirrors {@link mintBlobPutUrl}; a 409 means the relay can't
   * presign.
   */
  private async mintBlobGetUrl(
    hash: string,
  ): Promise<{ kind: 'presigned'; url: string } | { kind: 'unsupported' }> {
    const path = `/api/v1/blobs/${encodeURIComponent(hash)}/download-url`;
    try {
      const res = await this.requestJson<{ url?: string }>('POST', path, { auth: true });
      if (typeof res.url === 'string') {
        return { kind: 'presigned', url: res.url };
      }
      throw new RelayError(502, `${this.baseUrl}${path}`, 'malformed download-url response');
    } catch (err) {
      // 409 = relay is filesystem-backed (no presign) → caller proxies instead.
      if (err instanceof RelayError && err.status === 409) {
        return { kind: 'unsupported' };
      }
      throw err;
    }
  }

  async blobExists(hash: string): Promise<boolean> {
    try {
      await this.requestRaw('HEAD', `/api/blobs/${encodeURIComponent(hash)}`);
      return true;
    } catch (err) {
      if (err instanceof RelayError && err.status === 404) return false;
      throw err;
    }
  }

  /**
   * Request a presigned PUT so blob bytes upload directly to object storage,
   * bypassing the relay (`POST /api/v1/blobs/:hash/upload-url`). Returns
   * `exists` (dedup), `unsupported` (filesystem backend — use `uploadBlob`), or
   * `presigned` (PUT then `finalizeBlob`). A 507/413 (over quota / too large)
   * propagates as a `RelayError`.
   */
  async mintBlobPutUrl(
    hash: string,
    opts: { size: number; mimeType: string },
  ): Promise<BlobUploadMint> {
    const path = `/api/v1/blobs/${encodeURIComponent(hash)}/upload-url`;
    try {
      const res = await this.requestJson<{
        exists?: boolean;
        url?: string;
        headers?: Record<string, string>;
        expiresAt?: number;
        key?: string;
      }>('POST', path, { auth: true, body: { size: opts.size, mimeType: opts.mimeType } });
      if (res.exists === true) {
        return { kind: 'exists' };
      }
      if (typeof res.url === 'string') {
        return {
          kind: 'presigned',
          url: res.url,
          headers: res.headers ?? {},
          expiresAt: res.expiresAt ?? 0,
          key: res.key ?? '',
        };
      }
      throw new RelayError(502, `${this.baseUrl}${path}`, 'malformed upload-url response');
    } catch (err) {
      // 409 = relay is filesystem-backed (no presign) → caller proxies instead.
      if (err instanceof RelayError && err.status === 409) {
        return { kind: 'unsupported' };
      }
      throw err;
    }
  }

  /**
   * PUT blob bytes directly to a presigned object-storage URL. No
   * `Authorization` is sent (the URL self-authenticates via its query string),
   * and the `Blob` is streamed as the body so a large upload never materializes
   * as an ArrayBuffer on the JS heap. The signed headers (content-type /
   * -length) are echoed so the signature validates.
   */
  async putBlobToUrl(url: string, headers: Record<string, string>, body: Blob): Promise<void> {
    const res = await this.fetchWithTimeout(
      url,
      { method: 'PUT', headers, body },
      BLOB_TRANSFER_TIMEOUT_MS,
    );
    if (!res.ok) {
      throw await buildRelayError(res, url);
    }
  }

  /**
   * Tell the relay a direct upload landed (`POST /api/v1/blobs/:hash/finalize`):
   * it HEADs the object for the authoritative size, enforces the quota, and
   * grants the workspace ACL. A 404 (`object_not_uploaded`) or 507 propagates.
   */
  async finalizeBlob(hash: string, opts: { mimeType: string }): Promise<void> {
    await this.requestJson('POST', `/api/v1/blobs/${encodeURIComponent(hash)}/finalize`, {
      auth: true,
      body: { mimeType: opts.mimeType },
    });
  }

  // ============ Internals ============

  private async requestJson<T>(
    method: string,
    path: string,
    opts: { body?: unknown; auth?: boolean; timeoutMs?: number } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    const token = opts.auth === false ? undefined : this.getToken();
    if (token !== undefined) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const url = `${this.baseUrl}${path}`;
    const init: RequestInit = { method, headers };
    if (opts.body !== undefined) {
      init.body = JSON.stringify(opts.body);
    }
    const wasAuthed = token !== undefined;
    const timeoutMs = opts.timeoutMs ?? this.requestTimeoutMs;
    const res = await this.fetchWithTimeout(url, init, timeoutMs);
    if (!res.ok) {
      const err = await inTime(buildRelayError(res, url), url, timeoutMs);
      // JP-396: only a GENUINE token rejection should drop the signed-in
      // session. A transient relay-validation 401 (a cold-pod JWKS that isn't
      // loaded yet) must not — the same token succeeds once the relay warms.
      if (res.status === 401 && wasAuthed && !isTransientAuthFailure(err.message)) {
        this.onUnauthorized?.();
      }
      throw err;
    }
    // 204 No Content -> return empty object cast to T.
    if (res.status === 204) {
      return {} as T;
    }
    // What's asked for can be a large document on a slow line. The answer to a change is short.
    const answer = res.json() as Promise<T>;
    return method === 'GET' ? answer : inTime(answer, url, timeoutMs);
  }

  private async requestRaw(
    method: string,
    path: string,
    opts: { body?: BodyInit; contentType?: string; timeoutMs?: number } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = {};
    if (opts.contentType !== undefined) {
      headers['Content-Type'] = opts.contentType;
    }
    const token = this.getToken();
    if (token !== undefined) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const url = `${this.baseUrl}${path}`;
    const init: RequestInit = { method, headers };
    if (opts.body !== undefined) {
      init.body = opts.body;
    }
    const wasAuthed = token !== undefined;
    const timeoutMs = opts.timeoutMs ?? this.requestTimeoutMs;
    const res = await this.fetchWithTimeout(url, init, timeoutMs);
    if (!res.ok) {
      const err = await inTime(buildRelayError(res, url), url, timeoutMs);
      // JP-396: only a GENUINE token rejection should drop the signed-in
      // session. A transient relay-validation 401 (a cold-pod JWKS that isn't
      // loaded yet) must not — the same token succeeds once the relay warms.
      if (res.status === 401 && wasAuthed && !isTransientAuthFailure(err.message)) {
        this.onUnauthorized?.();
      }
      throw err;
    }
    return res;
  }

  /**
   * `fetch` with an abort-based timeout. A stalled request is aborted and
   * surfaced as a 504 `RelayError` — numeric status, so `BlobSyncService`
   * retries it and the save layer treats it as transient (queues for replay)
   * instead of leaving the doc stuck "syncing" (JP-127). `timeoutMs <= 0`
   * disables the timeout. The caller's `init` is spread so a future
   * caller-supplied `signal` still works; none does today.
   */
  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs: number,
  ): Promise<Response> {
    if (timeoutMs <= 0) {
      return this.fetchImpl(url, init);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal });
    } catch (err) {
      if (controller.signal.aborted) {
        throw new RelayError(504, url, `Request timed out after ${timeoutMs}ms`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** The rest of an answer whose headers have come, or the error that `fetchWithTimeout` ends with. */
function inTime<T>(reading: Promise<T>, url: string, timeoutMs: number): Promise<T> {
  if (timeoutMs <= 0) return reading;
  let timer: ReturnType<typeof setTimeout>;
  const tooLong = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new RelayError(504, url, `The answer wasn't complete after ${timeoutMs}ms`)), timeoutMs);
  });
  return Promise.race([reading, tooLong]).finally(() => clearTimeout(timer));
}

/**
 * Extract a `RelayError` from a non-2xx response. Tries to read a
 * JSON `{ error: string }` body first; falls back to status text. A
 * 409 with `{ errorCode: "VERSION_CONFLICT", currentVersion }` is
 * surfaced as a typed `VersionConflictError` so callers can branch on
 * `instanceof` without sniffing strings.
 */
async function buildRelayError(res: Response, url: string): Promise<RelayError> {
  let message = res.statusText;
  let parsed: unknown;
  try {
    const contentType = res.headers.get('content-type') ?? '';
    if (contentType.includes('application/json')) {
      parsed = await res.json();
      const body = parsed as { error?: string };
      if (typeof body.error === 'string' && body.error.length > 0) {
        message = body.error;
      }
    } else {
      const text = await res.text();
      if (text.length > 0) message = text;
    }
  } catch {
    // Ignore parse errors; fall back to statusText.
  }

  if (
    res.status === 409 &&
    parsed !== null &&
    typeof parsed === 'object' &&
    (parsed as { errorCode?: unknown }).errorCode === 'VERSION_CONFLICT'
  ) {
    const current = (parsed as { currentVersion?: unknown }).currentVersion;
    if (typeof current === 'number') {
      return new VersionConflictError(url, current);
    }
  }

  return new RelayError(res.status, url, message, parsed);
}
