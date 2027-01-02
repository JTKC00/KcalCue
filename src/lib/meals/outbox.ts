import type { MealRecord } from "./types";
import { preservePreviousPortionAnchor } from "@/lib/domain/editable-meal";
import { resolveCalorieCorrection } from "./calories";
import { readAnalysisProvenance } from "@/lib/domain/analysis-provenance";

export interface PhotoUploadIntent {
  uploadId: string;
  sha256: string;
  byteSize: number;
  pipelineVersion: number;
  status: "pending" | "staged";
}

export interface PendingMeal {
  id: string;
  kind: "save" | "delete";
  record: MealRecord;
  expectedVersion: number;
  error?: string;
  photoUpload?: PhotoUploadIntent;
  removePhoto?: boolean;
  seq?: number;
}

export interface SyncState {
  remote: MealRecord[];
  jobs: PendingMeal[];
  syncedAt: string | null;
  revision?: string;
}

// Call inside the account's IndexedDB write transaction. Another tab can hold
// an older meal object, but must not enqueue a command against an older local
// version or revive a meal already queued for deletion.
export function hasCurrentMealVersion(
  state: SyncState,
  mealId: string,
  expectedVersion: number,
  allowCreate = true
): boolean {
  if (
    state.jobs.some((job) => job.record.id === mealId && job.kind === "delete")
  )
    return false;
  const current = visibleMeals(state).find((meal) => meal.id === mealId);
  return current
    ? current.version === expectedVersion
    : allowCreate && expectedVersion === 0;
}

const empty = (): SyncState => ({ remote: [], jobs: [], syncedAt: null });
const PHOTO_STORE = "photoPayloads";
const PHOTO_JOBS_STORE = "photoJobs";
const MAX_PHOTO_BYTES = 2 * 1024 * 1024;
const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface StoredAccountState extends SyncState {
  photoEpoch?: string;
}

interface StoredPhotoJobs {
  epoch: string;
  jobs: PendingMeal[];
}

interface PhotoPayload {
  uid: string;
  uploadId: string;
  bytes?: Uint8Array;
  type?: string;
  blob?: Blob;
  sha256: string;
  byteSize: number;
}

function toPublicSyncState(
  state: StoredAccountState,
  jobs: PendingMeal[]
): SyncState {
  const clean: StoredAccountState = { ...state };
  delete clean.photoEpoch;
  return { ...clean, jobs };
}

function readStoredPhotoJobs(
  raw: StoredPhotoJobs | PendingMeal[] | undefined,
  accountEpoch: string | undefined
): { jobs: PendingMeal[]; epoch?: string; orphaned: boolean } {
  if (!raw) return { jobs: [], orphaned: false };
  if (Array.isArray(raw)) {
    if (raw.length === 0) return { jobs: [], orphaned: false };
    return accountEpoch
      ? { jobs: raw, epoch: accountEpoch, orphaned: false }
      : { jobs: [], orphaned: true };
  }
  if (!Array.isArray(raw.jobs) || raw.jobs.length === 0) {
    return { jobs: [], orphaned: false };
  }
  if (!accountEpoch || raw.epoch !== accountEpoch) {
    return { jobs: [], orphaned: true };
  }
  return { jobs: raw.jobs, epoch: raw.epoch, orphaned: false };
}

function writeSplitState(
  accounts: IDBObjectStore,
  photoJobsStore: IDBObjectStore | null,
  uid: string,
  state: StoredAccountState,
  split: { accountJobs: PendingMeal[]; photoJobs: PendingMeal[] },
  existingEpoch?: string
) {
  const clean: StoredAccountState = { ...state };
  delete clean.photoEpoch;
  if (split.photoJobs.length > 0 && photoJobsStore) {
    const epoch = existingEpoch ?? crypto.randomUUID();
    accounts.put(
      {
        ...clean,
        jobs: split.accountJobs,
        photoEpoch: epoch,
      } satisfies StoredAccountState,
      uid
    );
    photoJobsStore.put(
      { epoch, jobs: split.photoJobs } satisfies StoredPhotoJobs,
      uid
    );
  } else {
    accounts.put({ ...clean, jobs: split.accountJobs }, uid);
    if (photoJobsStore) photoJobsStore.delete(uid);
  }
}

function storageError(tx: IDBTransaction, request?: IDBRequest) {
  return tx.error ?? request?.error ?? new Error("Local storage failed");
}

function abortWith(
  tx: IDBTransaction,
  error: unknown,
  reject: (error: unknown) => void
) {
  try {
    tx.abort();
  } catch {
    /* The transaction already failed. */
  }
  reject(error);
}

function mergeJobs(
  accountJobs: PendingMeal[],
  photoJobs: PendingMeal[]
): PendingMeal[] {
  if (photoJobs.length === 0) return accountJobs;
  return [...accountJobs, ...photoJobs].sort(
    (a, b) => (a.seq ?? -1) - (b.seq ?? -1)
  );
}

function splitJobs(jobs: PendingMeal[]): {
  accountJobs: PendingMeal[];
  photoJobs: PendingMeal[];
} {
  const photoMealIds = new Set<string>();
  let anyPhoto = false;
  for (const job of jobs) {
    if (job.photoUpload || job.removePhoto) {
      anyPhoto = true;
      photoMealIds.add(job.record.id);
    }
  }
  if (!anyPhoto) {
    return { accountJobs: jobs, photoJobs: [] };
  }
  let nextSeq = jobs.reduce((max, job) => Math.max(max, job.seq ?? 0), 0);
  const sequenced = jobs.map((job) =>
    job.seq === undefined ? { ...job, seq: ++nextSeq } : job
  );
  const accountJobs: PendingMeal[] = [];
  const photoJobs: PendingMeal[] = [];
  for (const job of sequenced) {
    if (job.photoUpload || job.removePhoto || photoMealIds.has(job.record.id)) {
      photoJobs.push(job);
    } else {
      accountJobs.push(job);
    }
  }
  return { accountJobs, photoJobs };
}

function hasIsolatedJob(jobs: PendingMeal[]): boolean {
  return jobs.some((job) => Boolean(job.photoUpload || job.removePhoto));
}

async function open() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    // Open the installed schema. A pinned v1 opener fails with VersionError
    // after a later client adds object stores for atomic photo payloads/jobs.
    const request = indexedDB.open("kcalcue-sync");
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains("accounts"))
        request.result.createObjectStore("accounts");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// Upgrade only when a photo or removePhoto intent is queued. Legacy v1 tabs
// only read `accounts`, so isolating photo/removePhoto/dependent jobs into
// `photoJobs` prevents an old tab from dropping photo intents.
async function openForPhoto() {
  const current = await open();
  if (
    current.objectStoreNames.contains(PHOTO_STORE) &&
    current.objectStoreNames.contains(PHOTO_JOBS_STORE)
  )
    return current;
  const nextVersion = current.version + 1;
  current.close();
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("kcalcue-sync", nextVersion);
    let blocked = false;
    request.onblocked = () => {
      blocked = true;
      reject(new Error("Photo storage upgrade blocked by another tab"));
    };
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(PHOTO_STORE)) {
        const store = db.createObjectStore(PHOTO_STORE, {
          keyPath: ["uid", "uploadId"],
        });
        store.createIndex("uid", "uid");
      }
      if (!db.objectStoreNames.contains(PHOTO_JOBS_STORE)) {
        db.createObjectStore(PHOTO_JOBS_STORE);
      }
    };
    request.onsuccess = () => {
      if (blocked) request.result.close();
      else resolve(request.result);
    };
    request.onerror = () => reject(request.error);
  });
}

function clearPhotoRows(
  store: IDBObjectStore,
  uid: string,
  uploadIds?: string[],
  onDone?: () => void
) {
  if (uploadIds) {
    for (const uploadId of new Set(uploadIds)) store.delete([uid, uploadId]);
    onDone?.();
    return;
  }
  const cursor = store.indexNames.contains("uid")
    ? store.index("uid").openKeyCursor(IDBKeyRange.only(uid))
    : store.openKeyCursor();
  cursor.onsuccess = () => {
    const row = cursor.result;
    if (row) {
      if (Array.isArray(row.primaryKey) && row.primaryKey[0] === uid)
        store.delete(row.primaryKey);
      row.continue();
    } else {
      onDone?.();
    }
  };
}

interface PreparedPhotoUploadPayload {
  photoUpload: PhotoUploadIntent;
  payload: PhotoPayload;
}

async function preparePhotoUploadPayload(
  uid: string,
  uploadId: string,
  blob: Blob,
  pipelineVersion = 1
): Promise<PreparedPhotoUploadPayload> {
  if (
    !uid ||
    !uuidPattern.test(uploadId) ||
    pipelineVersion !== 1 ||
    blob.type !== "image/jpeg" ||
    blob.size < 1 ||
    blob.size > MAX_PHOTO_BYTES
  )
    throw new Error("Invalid photo upload intent");
  const buffer = await blob.arrayBuffer();
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  const sha256 = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
  const payloadBytes = new Uint8Array(buffer);
  const photoUpload: PhotoUploadIntent = {
    uploadId,
    pipelineVersion,
    sha256,
    byteSize: blob.size,
    status: "pending",
  };
  return {
    photoUpload,
    payload: {
      uid,
      uploadId,
      bytes: payloadBytes,
      type: blob.type,
      sha256,
      byteSize: blob.size,
    },
  };
}

interface SplitOutboxTransactionOptions<T> {
  db: IDBDatabase;
  uid: string;
  storeNames: string[];
  mode: IDBTransactionMode;
  onAbort?: (resolve: (value: T) => void) => boolean;
}

interface SplitOutboxContext<T> {
  tx: IDBTransaction;
  accounts: IDBObjectStore;
  photoJobsStore: IDBObjectStore | null;
  photos: IDBObjectStore | null;
  accountResult: StoredAccountState | undefined;
  photoJobsResult: StoredPhotoJobs | PendingMeal[] | undefined;
  base: StoredAccountState;
  photoState: { jobs: PendingMeal[]; epoch?: string; orphaned: boolean };
  current: SyncState;
  setResult: (result: T) => void;
  commit: (
    nextState: StoredAccountState,
    jobs: PendingMeal[],
    existingEpoch?: string
  ) => SyncState;
  abort: (error: unknown) => void;
  guard: <Args extends unknown[]>(
    fn: (...args: Args) => void
  ) => (...args: Args) => void;
}

function runSplitOutboxTransaction<T>(
  options: SplitOutboxTransactionOptions<T>,
  run: (ctx: SplitOutboxContext<T>) => void
): Promise<T> {
  const { db, uid, storeNames, mode, onAbort } = options;
  const hasPhotoJobs = storeNames.includes(PHOTO_JOBS_STORE);
  const hasPhotos = storeNames.includes(PHOTO_STORE);
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(storeNames, mode);
    const accounts = tx.objectStore("accounts");
    const photoJobsStore = hasPhotoJobs
      ? tx.objectStore(PHOTO_JOBS_STORE)
      : null;
    const photos = hasPhotos ? tx.objectStore(PHOTO_STORE) : null;
    const accountRequest = accounts.get(uid);
    const photoJobsRequest = photoJobsStore ? photoJobsStore.get(uid) : null;
    let value = undefined as T;
    let accountResult: StoredAccountState | undefined;
    let photoJobsResult: StoredPhotoJobs | PendingMeal[] | undefined;
    let accountLoaded = false;
    let photoJobsLoaded = !photoJobsRequest;

    const abort = (error: unknown) => {
      abortWith(tx, error, reject);
    };

    const guard =
      <Args extends unknown[]>(fn: (...args: Args) => void) =>
      (...args: Args) => {
        try {
          fn(...args);
        } catch (error) {
          abort(error);
        }
      };

    const commit = (
      nextState: StoredAccountState,
      jobs: PendingMeal[],
      existingEpoch?: string
    ): SyncState => {
      const split = splitJobs(jobs);
      const publicState = toPublicSyncState(
        nextState,
        mergeJobs(split.accountJobs, split.photoJobs)
      );
      writeSplitState(
        accounts,
        photoJobsStore,
        uid,
        nextState,
        split,
        existingEpoch
      );
      return publicState;
    };

    const tryRun = guard(() => {
      if (!accountLoaded || !photoJobsLoaded) return;
      const base: StoredAccountState = accountResult ?? empty();
      const photoState = hasPhotoJobs
        ? readStoredPhotoJobs(photoJobsResult, base.photoEpoch)
        : { jobs: [], orphaned: false };
      const current = toPublicSyncState(
        base,
        mergeJobs(base.jobs, photoState.jobs)
      );
      run({
        tx,
        accounts,
        photoJobsStore,
        photos,
        accountResult,
        photoJobsResult,
        base,
        photoState,
        current,
        setResult: (nextValue) => {
          value = nextValue;
        },
        commit,
        abort,
        guard,
      });
    });

    accountRequest.onsuccess = () => {
      accountResult = accountRequest.result;
      accountLoaded = true;
      tryRun();
    };
    if (photoJobsRequest) {
      photoJobsRequest.onsuccess = () => {
        photoJobsResult = photoJobsRequest.result;
        photoJobsLoaded = true;
        tryRun();
      };
    }
    tx.oncomplete = () => resolve(value);
    tx.onerror = tx.onabort = () => {
      if (onAbort?.(resolve)) return;
      reject(storageError(tx, accountRequest));
    };
  });
}

async function purgeOrphanedPhotoOutbox(
  db: IDBDatabase,
  uid: string
): Promise<void> {
  const hasPhotoJobs = db.objectStoreNames.contains(PHOTO_JOBS_STORE);
  const hasPhotos = db.objectStoreNames.contains(PHOTO_STORE);
  if (!hasPhotoJobs && !hasPhotos) return;
  const storeNames = [
    "accounts",
    ...(hasPhotoJobs ? [PHOTO_JOBS_STORE] : []),
    ...(hasPhotos ? [PHOTO_STORE] : []),
  ];
  await runSplitOutboxTransaction<void>(
    { db, uid, storeNames, mode: "readwrite" },
    ({
      accountResult,
      photoJobsResult,
      photoState,
      photoJobsStore,
      photos,
    }) => {
      const hasActiveEpoch =
        typeof accountResult?.photoEpoch === "string" &&
        accountResult.photoEpoch.length > 0;
      if (!photoState.orphaned && hasActiveEpoch) return;
      if (photoJobsStore && photoJobsResult !== undefined)
        photoJobsStore.delete(uid);
      if (photos) clearPhotoRows(photos, uid);
    }
  );
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function sameJobIntent(existing: PendingMeal, proposed: PendingMeal) {
  const a = existing.photoUpload;
  const b = proposed.photoUpload;
  return (
    existing.kind === "save" &&
    proposed.kind === "save" &&
    existing.id === proposed.id &&
    existing.expectedVersion === proposed.expectedVersion &&
    existing.record.id === proposed.record.id &&
    stableStringify({ ...existing.record, updatedAt: undefined }) ===
      stableStringify({ ...proposed.record, updatedAt: undefined }) &&
    a?.uploadId === b?.uploadId &&
    a?.pipelineVersion === b?.pipelineVersion &&
    a?.sha256 === b?.sha256 &&
    a?.byteSize === b?.byteSize
  );
}

export async function enqueuePhotoMeal(
  uid: string,
  job: Omit<PendingMeal, "photoUpload"> & {
    photoUpload: Pick<PhotoUploadIntent, "uploadId" | "pipelineVersion">;
  },
  blob: Blob
): Promise<SyncState> {
  const { uploadId, pipelineVersion } = job.photoUpload;
  if (job.kind !== "save" || job.record.userId !== uid)
    throw new Error("Invalid photo upload intent");
  const { photoUpload, payload: photoPayload } =
    await preparePhotoUploadPayload(uid, uploadId, blob, pipelineVersion);
  const queued: PendingMeal = { ...job, photoUpload };
  const db = await openForPhoto();
  try {
    return await runSplitOutboxTransaction<SyncState>(
      {
        db,
        uid,
        storeNames: ["accounts", PHOTO_JOBS_STORE, PHOTO_STORE],
        mode: "readwrite",
      },
      ({
        photoJobsStore,
        photos,
        base,
        photoState,
        current,
        setResult,
        commit,
        abort,
        guard,
      }) => {
        if (!photoJobsStore || !photos) {
          abort(new Error("Photo storage unavailable"));
          return;
        }
        const runEnqueue = () => {
          if (current.remote.some((record) => record.mutationId === job.id)) {
            abort(new Error("Mutation already acknowledged"));
            return;
          }
          const existing = current.jobs.find(
            (pending) => pending.id === job.id
          );
          if (
            current.jobs.some(
              (pending) =>
                pending.record.id === job.record.id &&
                (pending.error || pending.kind === "delete")
            )
          ) {
            abort(new Error("Conflicting pending meal"));
            return;
          }
          if (existing && !sameJobIntent(existing, queued)) {
            abort(new Error("Conflicting photo mutation"));
            return;
          }
          if (
            !existing &&
            !hasCurrentMealVersion(current, job.record.id, job.expectedVersion)
          ) {
            abort(new Error("Conflicting pending meal"));
            return;
          }
          if (
            current.jobs.some(
              (pending) =>
                pending.id !== job.id &&
                pending.photoUpload?.uploadId === uploadId
            )
          ) {
            abort(new Error("Photo upload ID already queued"));
            return;
          }
          const payloadRequest = photos.get([uid, uploadId]);
          payloadRequest.onsuccess = guard(() => {
            const payload = payloadRequest.result as PhotoPayload | undefined;
            if (existing) {
              if (
                !payload ||
                payload.sha256 !== photoUpload.sha256 ||
                payload.byteSize !== photoUpload.byteSize
              ) {
                abort(new Error("Conflicting photo payload"));
                return;
              }
              setResult(current);
            } else {
              if (payload) {
                abort(new Error("Photo upload ID already exists"));
                return;
              }
              photos.put(photoPayload);
              setResult(
                commit(
                  base,
                  [...current.jobs, queued],
                  photoState.orphaned ? undefined : photoState.epoch
                )
              );
            }
          });
        };

        if (photoState.orphaned) {
          photoJobsStore.delete(uid);
          clearPhotoRows(photos, uid, undefined, guard(runEnqueue));
        } else {
          runEnqueue();
        }
      }
    );
  } finally {
    db.close();
  }
}

export async function readPhotoPayload(
  uid: string,
  uploadId: string
): Promise<Blob | null> {
  const db = await open();
  try {
    if (!db.objectStoreNames.contains(PHOTO_STORE)) return null;
    const hasPhotoJobs = db.objectStoreNames.contains(PHOTO_JOBS_STORE);
    const storeNames = hasPhotoJobs
      ? ["accounts", PHOTO_JOBS_STORE, PHOTO_STORE]
      : [PHOTO_STORE];
    let orphaned = false;
    const result = await new Promise<Blob | null>((resolve, reject) => {
      const tx = db.transaction(storeNames, "readonly");
      const request = tx.objectStore(PHOTO_STORE).get([uid, uploadId]);
      const accountRequest = hasPhotoJobs
        ? tx.objectStore("accounts").get(uid)
        : null;
      const photoJobsRequest = hasPhotoJobs
        ? tx.objectStore(PHOTO_JOBS_STORE).get(uid)
        : null;
      let accountResult: StoredAccountState | undefined;
      let photoJobsResult: StoredPhotoJobs | PendingMeal[] | undefined;
      let rawPayload: PhotoPayload | undefined;
      let accountLoaded = !accountRequest;
      let photoJobsLoaded = !photoJobsRequest;
      let photoLoaded = false;
      let value: Blob | null = null;

      const tryResolve = () => {
        if (!accountLoaded || !photoJobsLoaded || !photoLoaded) return;
        if (
          hasPhotoJobs &&
          readStoredPhotoJobs(photoJobsResult, accountResult?.photoEpoch)
            .orphaned
        ) {
          orphaned = true;
          value = null;
          return;
        }
        if (rawPayload?.bytes) {
          value = new Blob([new Uint8Array(rawPayload.bytes)], {
            type: rawPayload.type || "image/jpeg",
          });
        } else {
          value = rawPayload?.blob ?? null;
        }
      };

      request.onsuccess = () => {
        rawPayload = request.result as PhotoPayload | undefined;
        photoLoaded = true;
        tryResolve();
      };
      if (accountRequest) {
        accountRequest.onsuccess = () => {
          accountResult = accountRequest.result;
          accountLoaded = true;
          tryResolve();
        };
      }
      if (photoJobsRequest) {
        photoJobsRequest.onsuccess = () => {
          photoJobsResult = photoJobsRequest.result;
          photoJobsLoaded = true;
          tryResolve();
        };
      }
      tx.oncomplete = () => resolve(value);
      tx.onerror = tx.onabort = () => reject(storageError(tx, request));
    });
    if (orphaned) await purgeOrphanedPhotoOutbox(db, uid);
    return result;
  } finally {
    db.close();
  }
}

export async function markPhotoUploadStaged(
  uid: string,
  uploadId: string
): Promise<SyncState> {
  const db = await open();
  try {
    if (
      !db.objectStoreNames.contains(PHOTO_STORE) ||
      !db.objectStoreNames.contains(PHOTO_JOBS_STORE)
    )
      throw new Error("Photo storage unavailable");
    return await runSplitOutboxTransaction<SyncState>(
      {
        db,
        uid,
        storeNames: ["accounts", PHOTO_JOBS_STORE, PHOTO_STORE],
        mode: "readwrite",
      },
      ({
        photos,
        base,
        photoState,
        current,
        setResult,
        commit,
        abort,
        guard,
      }) => {
        if (!photos) {
          abort(new Error("Photo storage unavailable"));
          return;
        }
        const job = current.jobs.find(
          (pending) => pending.photoUpload?.uploadId === uploadId
        );
        if (!job?.photoUpload) {
          abort(new Error("Photo upload intent missing"));
          return;
        }
        const payloadRequest = photos.get([uid, uploadId]);
        payloadRequest.onsuccess = guard(() => {
          const payload = payloadRequest.result as PhotoPayload | undefined;
          if (
            !payload ||
            payload.sha256 !== job.photoUpload?.sha256 ||
            payload.byteSize !== job.photoUpload.byteSize
          ) {
            abort(new Error("Photo upload payload missing"));
            return;
          }
          const updatedJobs = current.jobs.map((pending) =>
            pending === job
              ? {
                  ...pending,
                  photoUpload: {
                    ...job.photoUpload!,
                    status: "staged" as const,
                  },
                }
              : pending
          );
          setResult(commit(base, updatedJobs, photoState.epoch));
        });
      }
    );
  } finally {
    db.close();
  }
}

export async function replaceExpiredPhotoJobAndPayload(
  uid: string,
  oldUploadId: string,
  newUploadId: string,
  blob: Blob,
  replaceJob: (state: SyncState, newIntent: PhotoUploadIntent) => SyncState
): Promise<SyncState> {
  const { photoUpload: newIntent, payload: photoPayload } =
    await preparePhotoUploadPayload(uid, newUploadId, blob);
  const db = await openForPhoto();
  try {
    return await runSplitOutboxTransaction<SyncState>(
      {
        db,
        uid,
        storeNames: ["accounts", PHOTO_JOBS_STORE, PHOTO_STORE],
        mode: "readwrite",
      },
      ({ photos, photoState, current, setResult, commit, abort, guard }) => {
        if (!photos) {
          abort(new Error("Photo storage unavailable"));
          return;
        }
        const payloadRequest = photos.get([uid, newUploadId]);
        payloadRequest.onsuccess = guard(() => {
          if (payloadRequest.result) {
            abort(new Error("Photo upload ID already exists"));
            return;
          }
          const next = replaceJob(current, newIntent);
          if (
            next.jobs.some(
              (pending) => pending.photoUpload?.uploadId === oldUploadId
            )
          )
            throw new Error("Cannot clear a queued photo payload");
          photos.put(photoPayload);
          clearPhotoRows(photos, uid, [oldUploadId]);
          setResult(commit(next, next.jobs, photoState.epoch));
        });
      }
    );
  } finally {
    db.close();
  }
}

export async function changeSyncStateAndClearPhotos(
  uid: string,
  change: (state: SyncState) => SyncState,
  uploadIds: string[]
): Promise<SyncState> {
  const db = await open();
  try {
    const hasPhotos = db.objectStoreNames.contains(PHOTO_STORE);
    const hasPhotoJobs = db.objectStoreNames.contains(PHOTO_JOBS_STORE);
    if ((!hasPhotos || !hasPhotoJobs) && uploadIds.length)
      throw new Error("Photo storage unavailable");
    const storeNames = [
      "accounts",
      ...(hasPhotoJobs ? [PHOTO_JOBS_STORE] : []),
      ...(hasPhotos ? [PHOTO_STORE] : []),
    ];
    return await runSplitOutboxTransaction<SyncState>(
      { db, uid, storeNames, mode: "readwrite" },
      ({ photos, photoState, current, setResult, commit }) => {
        const next = change(current);
        if (
          next.jobs.some(
            (pending) =>
              pending.photoUpload &&
              uploadIds.includes(pending.photoUpload.uploadId)
          )
        )
          throw new Error("Cannot clear a queued photo payload");
        setResult(
          commit(
            next,
            next.jobs,
            photoState.orphaned ? undefined : photoState.epoch
          )
        );
        if (photos)
          clearPhotoRows(
            photos,
            uid,
            photoState.orphaned ? undefined : uploadIds
          );
      }
    );
  } finally {
    db.close();
  }
}

async function runChangeSyncState(
  db: IDBDatabase,
  uid: string,
  change?: (state: SyncState) => SyncState
): Promise<{
  state: SyncState;
  needsPhotoUpgrade: boolean;
  needsOrphanPurge: boolean;
}> {
  const hasPhotoJobs = db.objectStoreNames.contains(PHOTO_JOBS_STORE);
  const storeNames = hasPhotoJobs
    ? ["accounts", PHOTO_JOBS_STORE]
    : ["accounts"];
  let needsPhotoUpgrade = false;
  let needsOrphanPurge = false;
  const state = await runSplitOutboxTransaction<SyncState>(
    {
      db,
      uid,
      storeNames,
      mode: change ? "readwrite" : "readonly",
      onAbort: (resolve) => {
        if (needsPhotoUpgrade || needsOrphanPurge) {
          resolve(empty());
          return true;
        }
        return false;
      },
    },
    ({ tx, photoState, current, setResult, commit }) => {
      if (!change) {
        if (photoState.orphaned) needsOrphanPurge = true;
        setResult(current);
        return;
      }
      if (photoState.orphaned) {
        needsOrphanPurge = true;
        tx.abort();
        return;
      }
      const next = change(structuredClone(current));
      if (!hasPhotoJobs && hasIsolatedJob(next.jobs)) {
        needsPhotoUpgrade = true;
        tx.abort();
        return;
      }
      setResult(commit(next, next.jobs, photoState.epoch));
    }
  );
  return { state, needsPhotoUpgrade, needsOrphanPurge };
}

// One IDB transaction prevents tabs losing each other's queued changes.
// Photo/removePhoto/dependent jobs are stored in `photoJobs` so legacy tabs
// reading only `accounts` cannot consume or drop them.
export async function changeSyncState(
  uid: string,
  change?: (state: SyncState) => SyncState
): Promise<SyncState> {
  const db = await open();
  try {
    let result = await runChangeSyncState(db, uid, change);
    if (result.needsOrphanPurge) {
      await purgeOrphanedPhotoOutbox(db, uid);
      if (!change) return result.state;
      result = await runChangeSyncState(db, uid, change);
    }
    if (!result.needsPhotoUpgrade) return result.state;
  } finally {
    db.close();
  }
  const upgraded = await openForPhoto();
  try {
    const result = await runChangeSyncState(upgraded, uid, change);
    return result.state;
  } finally {
    upgraded.close();
  }
}

export function visibleMeals(state: SyncState) {
  const remote = new Map(state.remote.map((record) => [record.id, record]));
  const meals = new Map(remote);
  for (const job of state.jobs) {
    if (job.kind === "delete") meals.delete(job.record.id);
    else {
      const confirmed = remote.get(job.record.id);
      const previous = meals.get(job.record.id);
      const photoRefPatch = job.removePhoto
        ? { photoRef: null }
        : previous && "photoRef" in previous
          ? { photoRef: previous.photoRef }
          : confirmed && "photoRef" in confirmed
            ? { photoRef: confirmed.photoRef }
            : {};
      const previousItems = new Map(
        previous?.items.map((item) => [item.id, item]) ?? []
      );
      const visibleItems = previous
        ? job.record.items.map((item) =>
            preservePreviousPortionAnchor(item, previousItems.get(item.id))
          )
        : job.record.items;
      // An old queued edit may predate the first cloud acknowledgement. Its
      // editable values win, but cannot erase or replace confirmed metadata.
      meals.set(job.record.id, {
        ...job.record,
        items: visibleItems,
        // Edits cannot replace the accepted/first-queued analysis baseline.
        analysis: previous ? previous.analysis : job.record.analysis,
        originalItems: previous?.originalItems ?? job.record.originalItems,
        analysisProvenance: previous
          ? (previous.analysisProvenance ?? null)
          : job.record.analysis
            ? readAnalysisProvenance(
                job.record.analysisProvenance,
                job.record.mode
              )
            : null,
        calorieCorrection: resolveCalorieCorrection(
          job.record.calorieCorrection,
          visibleItems,
          previous
        ),
        ...("journalNote" in job.record
          ? { journalNote: job.record.journalNote ?? null }
          : previous && "journalNote" in previous
            ? { journalNote: previous.journalNote ?? null }
            : {}),
        ...(confirmed
          ? {
              schemaVersion: confirmed.schemaVersion,
              createdAt: confirmed.createdAt,
            }
          : {}),
        ...photoRefPatch,
      });
    }
  }
  return [...meals.values()];
}

export async function clearOrphanedPhotoOutbox(uid: string): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  const db = await open();
  try {
    await purgeOrphanedPhotoOutbox(db, uid);
  } finally {
    db.close();
  }
}

export async function clearSyncState(uid: string) {
  const db = await open();
  try {
    const hasPhotos = db.objectStoreNames.contains(PHOTO_STORE);
    const hasPhotoJobs = db.objectStoreNames.contains(PHOTO_JOBS_STORE);
    const storeNames = [
      "accounts",
      ...(hasPhotoJobs ? [PHOTO_JOBS_STORE] : []),
      ...(hasPhotos ? [PHOTO_STORE] : []),
    ];
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(storeNames, "readwrite");
      tx.objectStore("accounts").put(empty(), uid);
      if (hasPhotoJobs) tx.objectStore(PHOTO_JOBS_STORE).delete(uid);
      if (hasPhotos) clearPhotoRows(tx.objectStore(PHOTO_STORE), uid);
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(storageError(tx));
    });
  } finally {
    db.close();
  }
}
