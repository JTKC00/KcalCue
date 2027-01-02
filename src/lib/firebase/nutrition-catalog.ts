import { promisify } from "node:util";
import { gunzip as gunzipCallback } from "node:zlib";
import type { Firestore } from "firebase-admin/firestore";
import { z } from "zod";
import { adminServices } from "./admin";
import {
  NUTRITION_CATALOG_SHARD_SCHEMA_VERSION,
  buildCatalogIndexAsync,
  compactCatalogEntrySchema,
  emptyCatalogIndex,
  firestoreCatalogShardHeaderSchema,
  type CatalogIndex,
  type CompactCatalogEntry,
  type FirestoreCatalogShard,
} from "@/lib/nutrition/catalog-entry";

export const NUTRITION_CATALOG_SHARDS_COLLECTION =
  "kcalcueNutritionCatalogShards";
export const DEFAULT_CATALOG_CACHE_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_CATALOG_LOAD_TIMEOUT_MS = 8 * 1000;
const MAX_SHARD_GUNZIP_BYTES = 4 * 1024 * 1024;
const ERROR_RETRY_COOLDOWN_MS = 30 * 1000;
const VALIDATION_CHUNK_SIZE = 100;
const VALIDATION_MAX_SLICE_MS = 4;
const JSON_ARRAY_CHUNK_CHARS = 120_000;

const SHARD_METADATA_FIELDS = [
  "schemaVersion",
  "sourceKey",
  "shardIndex",
  "shardCount",
  "syncedAt",
  "active",
  "entryCount",
] as const;

const shardMetadataSchema = z.object({
  schemaVersion: z.literal(NUTRITION_CATALOG_SHARD_SCHEMA_VERSION),
  sourceKey: z.string().min(1).max(80),
  shardIndex: z.number().int().nonnegative(),
  shardCount: z.number().int().positive(),
  syncedAt: z.iso.datetime(),
  active: z.boolean(),
  entryCount: z.number().int().nonnegative().optional(),
});

type ShardVersionMetadata = z.infer<typeof shardMetadataSchema>;

const gunzip = promisify(gunzipCallback);

function yieldToEventLoop(): Promise<void> {
  if (typeof setImmediate === "function") {
    return new Promise((resolve) => {
      setImmediate(resolve);
    });
  }
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

async function parseJsonArrayAsync(
  jsonText: string
): Promise<unknown[] | null> {
  if (jsonText.length < JSON_ARRAY_CHUNK_CHARS) {
    const parsed: unknown = JSON.parse(jsonText);
    return Array.isArray(parsed) ? parsed : null;
  }

  let idx = 0;
  const len = jsonText.length;
  while (idx < len && jsonText.charCodeAt(idx) <= 32) idx += 1;
  if (idx >= len || jsonText.charCodeAt(idx) !== 91 /* '[' */) {
    return null;
  }
  idx += 1;

  while (idx < len && jsonText.charCodeAt(idx) <= 32) idx += 1;
  if (idx < len && jsonText.charCodeAt(idx) === 93 /* ']' */) {
    let tail = idx + 1;
    while (tail < len && jsonText.charCodeAt(tail) <= 32) tail += 1;
    if (tail !== len) throw new SyntaxError("Unexpected trailing characters");
    return [];
  }

  const results: unknown[] = [];
  let chunkStart = idx;
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (; idx < len; idx++) {
    const code = jsonText.charCodeAt(idx);
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (code === 92 /* '\\' */) {
        escaped = true;
      } else if (code === 34 /* '"' */) {
        inString = false;
      }
      continue;
    }

    if (code === 34 /* '"' */) {
      inString = true;
    } else if (code === 123 /* '{' */ || code === 91 /* '[' */) {
      depth += 1;
    } else if (code === 125 /* '}' */ || code === 93 /* ']' */) {
      if (depth === 0) {
        if (code !== 93 /* ']' */) {
          throw new SyntaxError("Unexpected closing brace");
        }
        let tail = idx + 1;
        while (tail < len && jsonText.charCodeAt(tail) <= 32) tail += 1;
        if (tail !== len) {
          throw new SyntaxError("Unexpected trailing characters");
        }
        const segment = jsonText.slice(chunkStart, idx);
        if (segment.trim().length === 0) {
          throw new SyntaxError("Unexpected trailing comma");
        }
        const parsedChunk: unknown = JSON.parse(`[${segment}]`);
        if (!Array.isArray(parsedChunk)) return null;
        for (const item of parsedChunk) results.push(item);
        return results;
      }
      depth -= 1;
    } else if (code === 44 /* ',' */ && depth === 0) {
      if (idx - chunkStart >= JSON_ARRAY_CHUNK_CHARS) {
        const segment = jsonText.slice(chunkStart, idx);
        if (segment.trim().length === 0) {
          throw new SyntaxError("Unexpected empty array element");
        }
        const parsedChunk: unknown = JSON.parse(`[${segment}]`);
        if (!Array.isArray(parsedChunk)) return null;
        for (const item of parsedChunk) results.push(item);
        chunkStart = idx + 1;
        await yieldToEventLoop();
      }
    }
  }

  throw new SyntaxError("Unterminated JSON array");
}

async function decodeRawShardDoc(raw: unknown): Promise<unknown> {
  if (!raw || typeof raw !== "object") return raw;
  const record = raw as Record<string, unknown>;
  if (!(record.entriesGzip instanceof Uint8Array)) return raw;
  try {
    const gunzipped = await gunzip(Buffer.from(record.entriesGzip), {
      maxOutputLength: MAX_SHARD_GUNZIP_BYTES,
    });
    const jsonText = gunzipped.toString("utf8");
    await yieldToEventLoop();
    const entries = await parseJsonArrayAsync(jsonText);
    if (!Array.isArray(entries)) return null;
    if (
      typeof record.entryCount === "number" &&
      record.entryCount !== entries.length
    ) {
      return null;
    }
    const { entriesGzip: _omitGzip, entryCount: _omitCount, ...rest } = record;
    void _omitGzip;
    void _omitCount;
    return { ...rest, entries };
  } catch {
    return null;
  }
}

async function parseShardAsync(
  decoded: unknown
): Promise<FirestoreCatalogShard | null> {
  if (!decoded || typeof decoded !== "object") return null;
  const record = decoded as Record<string, unknown>;
  if (!Array.isArray(record.entries)) return null;

  const header = firestoreCatalogShardHeaderSchema.safeParse(record);
  if (!header.success) return null;

  const rawEntries = record.entries;
  const validatedEntries: CompactCatalogEntry[] = [];
  let sliceStart = performance.now();
  let processedInSlice = 0;

  for (let i = 0; i < rawEntries.length; i++) {
    const parsedEntry = compactCatalogEntrySchema.safeParse(rawEntries[i]);
    if (!parsedEntry.success) return null;
    validatedEntries.push(parsedEntry.data);
    processedInSlice += 1;

    if (
      i + 1 < rawEntries.length &&
      (processedInSlice >= VALIDATION_CHUNK_SIZE ||
        performance.now() - sliceStart >= VALIDATION_MAX_SLICE_MS)
    ) {
      await yieldToEventLoop();
      sliceStart = performance.now();
      processedInSlice = 0;
    }
  }

  return {
    ...header.data,
    entries: validatedEntries,
  };
}

interface CatalogCacheState {
  index: CatalogIndex;
  shardsBySource: Map<string, FirestoreCatalogShard[]>;
  expiresAt: number;
  inflight: Promise<CatalogIndex> | null;
  inflightForceFull: boolean;
  pendingForceRefresh: Promise<CatalogIndex> | null;
}

const cacheByDb = new WeakMap<Firestore, CatalogCacheState>();

function isQueryableFirestore(
  db: Firestore | null | undefined
): db is Firestore {
  return Boolean(db && typeof db.collection === "function");
}

interface VersionedShardLike {
  active: boolean;
  sourceKey: string;
  syncedAt: string;
  shardCount: number;
  shardIndex: number;
}

function selectCompleteShardsBySource<T extends VersionedShardLike>(
  validShards: readonly T[]
): {
  completeBySource: Map<string, T[]>;
  incompleteSources: string[];
  incompleteNewerVersions: string[];
} {
  const grouped = new Map<string, Map<string, T[]>>();
  for (const shard of validShards) {
    if (!shard.active) continue;
    let byVersion = grouped.get(shard.sourceKey);
    if (!byVersion) {
      byVersion = new Map();
      grouped.set(shard.sourceKey, byVersion);
    }
    const list = byVersion.get(shard.syncedAt);
    if (list) list.push(shard);
    else byVersion.set(shard.syncedAt, [shard]);
  }

  const completeBySource = new Map<string, T[]>();
  const incompleteSources: string[] = [];
  const incompleteNewerVersions: string[] = [];

  for (const [sourceKey, byVersion] of grouped) {
    const versions = [...byVersion.entries()].sort(([a], [b]) =>
      b.localeCompare(a)
    );
    let chosen: T[] | null = null;
    let chosenIndex = -1;
    for (let idx = 0; idx < versions.length; idx++) {
      const [, versionShards] = versions[idx]!;
      const expectedCount = versionShards[0]?.shardCount ?? 0;
      if (expectedCount <= 0 || versionShards.length !== expectedCount)
        continue;
      const seenIndexes = new Set<number>();
      let valid = true;
      for (const shard of versionShards) {
        if (
          shard.shardCount !== expectedCount ||
          shard.shardIndex < 0 ||
          shard.shardIndex >= expectedCount ||
          seenIndexes.has(shard.shardIndex)
        ) {
          valid = false;
          break;
        }
        seenIndexes.add(shard.shardIndex);
      }
      if (valid && seenIndexes.size === expectedCount) {
        chosen = versionShards;
        chosenIndex = idx;
        break;
      }
    }
    if (chosen) {
      completeBySource.set(sourceKey, chosen);
      if (chosenIndex > 0) {
        incompleteNewerVersions.push(sourceKey);
      }
    } else {
      incompleteSources.push(sourceKey);
    }
  }

  return { completeBySource, incompleteSources, incompleteNewerVersions };
}

function metadataMatchesCachedShards(
  metaDocs: readonly { data: () => unknown }[],
  cachedBySource: ReadonlyMap<string, FirestoreCatalogShard[]>
): boolean {
  if (cachedBySource.size === 0 || metaDocs.length === 0) return false;

  const validMeta: ShardVersionMetadata[] = [];
  for (const doc of metaDocs) {
    const parsed = shardMetadataSchema.safeParse(doc.data());
    if (!parsed.success) return false;
    validMeta.push(parsed.data);
  }

  const { completeBySource, incompleteSources, incompleteNewerVersions } =
    selectCompleteShardsBySource(validMeta);

  if (
    incompleteSources.length > 0 ||
    incompleteNewerVersions.length > 0 ||
    completeBySource.size !== cachedBySource.size
  ) {
    return false;
  }

  for (const [sourceKey, cachedShards] of cachedBySource) {
    const metaShards = completeBySource.get(sourceKey);
    if (!metaShards || metaShards.length !== cachedShards.length) return false;

    const cachedByIndex = new Map<number, FirestoreCatalogShard>();
    for (const shard of cachedShards) {
      cachedByIndex.set(shard.shardIndex, shard);
    }

    for (const meta of metaShards) {
      const cached = cachedByIndex.get(meta.shardIndex);
      if (!cached) return false;
      if (
        meta.syncedAt !== cached.syncedAt ||
        meta.shardCount !== cached.shardCount
      ) {
        return false;
      }
      if (
        meta.entryCount !== undefined &&
        meta.entryCount !== cached.entries.length
      ) {
        return false;
      }
    }
  }

  return true;
}

export function getNutritionCatalogDb(): Firestore | null {
  if (!process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID) return null;
  try {
    return adminServices().db;
  } catch {
    return null;
  }
}

export function clearNutritionCatalogCache(db?: Firestore): void {
  if (db) {
    cacheByDb.delete(db);
  }
}

function startCatalogRefresh(
  db: Firestore,
  state: CatalogCacheState,
  ttlMs: number,
  timeoutMs: number,
  now: number,
  forceFull: boolean
): Promise<CatalogIndex> {
  const skipMetadataCheck = forceFull || state.shardsBySource.size === 0;
  let settled = false;
  let loadPromise: Promise<CatalogIndex> | null = null;
  loadPromise = (async () => {
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    try {
      // Yield a microtask so `state.inflight = loadPromise` always runs before `finally`
      // even if a mock `db.collection()` throws synchronously.
      await Promise.resolve();

      const activeQuery = db
        .collection(NUTRITION_CATALOG_SHARDS_COLLECTION)
        .where("active", "==", true);

      const fetchSnapshotWithTimeout = async () => {
        if (
          !skipMetadataCheck &&
          state.shardsBySource.size > 0 &&
          typeof activeQuery.select === "function"
        ) {
          const metaSnapshot = await activeQuery
            .select(...SHARD_METADATA_FIELDS)
            .get();
          if (
            metadataMatchesCachedShards(metaSnapshot.docs, state.shardsBySource)
          ) {
            return { unchanged: true as const, snapshot: null };
          }
        }
        const snapshot = await activeQuery.get();
        return { unchanged: false as const, snapshot };
      };

      const fetchResult =
        timeoutMs > 0
          ? await Promise.race([
              fetchSnapshotWithTimeout(),
              new Promise<never>((_, reject) => {
                timeoutHandle = setTimeout(
                  () => reject(new Error("catalog_load_timeout")),
                  timeoutMs
                );
                if (
                  typeof timeoutHandle === "object" &&
                  "unref" in timeoutHandle
                ) {
                  timeoutHandle.unref();
                }
              }),
            ])
          : await fetchSnapshotWithTimeout();

      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }

      if (fetchResult.unchanged) {
        state.expiresAt = now + ttlMs;
        return state.index;
      }

      const snapshot = fetchResult.snapshot;
      const validShards: FirestoreCatalogShard[] = [];
      const invalidSources = new Set<string>();
      let skippedShards = 0;
      for (let idx = 0; idx < snapshot.docs.length; idx++) {
        if (idx > 0) {
          await yieldToEventLoop();
        }
        const doc = snapshot.docs[idx]!;
        const raw = doc.data();
        const decoded = await decodeRawShardDoc(raw);
        await yieldToEventLoop();
        const parsed = await parseShardAsync(decoded);
        if (parsed) {
          validShards.push(parsed);
        } else {
          skippedShards += 1;
          if (
            raw &&
            typeof raw.sourceKey === "string" &&
            raw.sourceKey.trim()
          ) {
            invalidSources.add(raw.sourceKey.trim());
          }
        }
      }

      const { completeBySource, incompleteSources, incompleteNewerVersions } =
        selectCompleteShardsBySource(validShards);

      // If NO complete shard set was returned (including an unexpectedly empty snapshot or
      // all-invalid/incomplete docs), preserve any usable stale index and retry on short cooldown.
      if (completeBySource.size === 0 && state.index.entryCount > 0) {
        console.error("[kcalcue:nutrition-catalog]", {
          loadFailed: true,
          emptyOrAllInvalidSnapshot: true,
          docCount: snapshot.docs.length,
          skippedInvalidShards: skippedShards,
          incompleteSources,
          staleEntries: state.index.entryCount,
        });
        state.expiresAt = now + Math.min(ttlMs, ERROR_RETRY_COOLDOWN_MS);
        return state.index;
      }

      const mergedBySource = new Map<string, FirestoreCatalogShard[]>(
        completeBySource
      );
      const missingSources: string[] = [];
      // Retain the last known complete shard set for any previously cached source that is
      // incomplete, invalid, or completely missing from this snapshot, and retry on short cooldown.
      for (const [prevSourceKey, prevShards] of state.shardsBySource) {
        if (!mergedBySource.has(prevSourceKey) && prevShards.length > 0) {
          mergedBySource.set(prevSourceKey, prevShards);
          if (
            !incompleteSources.includes(prevSourceKey) &&
            !invalidSources.has(prevSourceKey)
          ) {
            missingSources.push(prevSourceKey);
          }
        }
      }

      const degraded =
        skippedShards > 0 ||
        incompleteSources.length > 0 ||
        incompleteNewerVersions.length > 0 ||
        missingSources.length > 0;

      const activeShards = [...mergedBySource.values()].flat();
      await yieldToEventLoop();
      const nextIndex = await buildCatalogIndexAsync(activeShards);
      state.shardsBySource = mergedBySource;
      state.index = nextIndex;
      state.expiresAt =
        now + (degraded ? Math.min(ttlMs, ERROR_RETRY_COOLDOWN_MS) : ttlMs);

      if (degraded) {
        console.error("[kcalcue:nutrition-catalog]", {
          loadedShards: activeShards.length,
          loadedEntries: nextIndex.entryCount,
          skippedInvalidShards: skippedShards,
          incompleteSources,
          incompleteNewerVersions,
          missingSources,
        });
      }
      return nextIndex;
    } catch (error) {
      console.error("[kcalcue:nutrition-catalog]", {
        loadFailed: true,
        timedOut:
          error instanceof Error && error.message === "catalog_load_timeout",
        staleEntries: state.index.entryCount,
      });
      state.expiresAt = now + Math.min(ttlMs, ERROR_RETRY_COOLDOWN_MS);
      return state.index;
    } finally {
      if (timeoutHandle !== null) clearTimeout(timeoutHandle);
      settled = true;
      if (state.inflight === loadPromise) {
        state.inflight = null;
        state.inflightForceFull = false;
      }
    }
  })();

  if (!settled) {
    state.inflight = loadPromise;
    state.inflightForceFull = skipMetadataCheck;
  }
  return loadPromise;
}

export async function loadFirestoreNutritionCatalogIndex(
  db: Firestore | null | undefined,
  options?: {
    ttlMs?: number;
    now?: number;
    forceRefresh?: boolean;
    awaitRefreshOnExpiry?: boolean;
    timeoutMs?: number;
  }
): Promise<CatalogIndex> {
  if (!isQueryableFirestore(db)) return emptyCatalogIndex();

  const ttlMs = options?.ttlMs ?? DEFAULT_CATALOG_CACHE_TTL_MS;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_CATALOG_LOAD_TIMEOUT_MS;
  const now = options?.now ?? Date.now();
  const forceRefresh = Boolean(options?.forceRefresh);
  const awaitRefreshOnExpiry = Boolean(options?.awaitRefreshOnExpiry);
  const existing = cacheByDb.get(db);

  if (!forceRefresh && existing && existing.expiresAt > now) {
    return existing.index;
  }

  // Stale-while-revalidate: serve warm cached index immediately while running at most one
  // deduplicated background refresh (unless caller requires awaiting expiry refresh).
  if (
    !forceRefresh &&
    !awaitRefreshOnExpiry &&
    existing &&
    existing.index.entryCount > 0
  ) {
    if (!existing.inflight && !existing.pendingForceRefresh) {
      const backgroundRefresh = startCatalogRefresh(
        db,
        existing,
        ttlMs,
        timeoutMs,
        now,
        false
      );
      void backgroundRefresh.catch(() => {
        // Errors are already logged and handled inside startCatalogRefresh.
      });
    }
    return existing.index;
  }

  if (existing?.pendingForceRefresh) {
    return existing.pendingForceRefresh;
  }

  if (existing?.inflight) {
    if (!forceRefresh || existing.inflightForceFull) {
      return existing.inflight;
    }
    // A metadata-first refresh is already running; chain one deduplicated full
    // reload once it settles so metadata-only results cannot satisfy forceRefresh
    // and the older refresh cannot overwrite the newer forced reload.
    const previousInflight = existing.inflight;
    const chainedForce = (async () => {
      try {
        await previousInflight;
      } catch {
        // Errors are already logged and handled inside startCatalogRefresh.
      }
      if (existing.inflight && existing.inflightForceFull) {
        return existing.inflight;
      }
      return startCatalogRefresh(db, existing, ttlMs, timeoutMs, now, true);
    })().finally(() => {
      if (existing.pendingForceRefresh === chainedForce) {
        existing.pendingForceRefresh = null;
      }
    });
    existing.pendingForceRefresh = chainedForce;
    return chainedForce;
  }

  const state: CatalogCacheState = existing ?? {
    index: emptyCatalogIndex(),
    shardsBySource: new Map(),
    expiresAt: 0,
    inflight: null,
    inflightForceFull: false,
    pendingForceRefresh: null,
  };
  cacheByDb.set(db, state);

  return startCatalogRefresh(db, state, ttlMs, timeoutMs, now, forceRefresh);
}
