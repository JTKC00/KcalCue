import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import type { Firestore } from "firebase-admin/firestore";
import { afterEach, describe, expect, it, vi } from "vitest";

const zlibSpies = vi.hoisted(() => ({
  gunzipCalls: 0,
  gunzipSyncCalls: 0,
}));

vi.mock("node:zlib", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:zlib")>();
  return {
    ...actual,
    gunzip: (...args: Parameters<typeof actual.gunzip>) => {
      zlibSpies.gunzipCalls += 1;
      return actual.gunzip(...args);
    },
    gunzipSync: (...args: Parameters<typeof actual.gunzipSync>) => {
      zlibSpies.gunzipSyncCalls += 1;
      return actual.gunzipSync(...args);
    },
  };
});

import * as zlib from "node:zlib";
import {
  clearNutritionCatalogCache,
  loadFirestoreNutritionCatalogIndex,
} from "./nutrition-catalog";
import * as catalogEntry from "@/lib/nutrition/catalog-entry";
import {
  NUTRITION_CATALOG_SHARD_SCHEMA_VERSION,
  type CatalogSourceDefaults,
  type CompactCatalogEntry,
} from "@/lib/nutrition/catalog-entry";

interface MockShardDoc {
  schemaVersion: number;
  sourceKey: string;
  shardIndex: number;
  shardCount: number;
  syncedAt: string;
  active: boolean;
  entryCount: number;
  defaults: CatalogSourceDefaults;
  entriesGzip: Uint8Array;
}

function makeDefaults(
  sourceKey: string,
  kind: CatalogSourceDefaults["kind"] = "regional_hk",
  priority = 80
): CatalogSourceDefaults {
  return {
    sourceKey,
    kind,
    priority,
    provider: "kcalcue-reference",
    sourceLabel: sourceKey,
    attribution: `${sourceKey} attribution`,
    dataNotice: `${sourceKey} notice`,
    brandAliases: kind === "branded" ? ["mcdonalds", "麥當勞"] : [],
    retrievedAt: "2026-12-20",
  };
}

function makeEntry(id: string, displayName: string): CompactCatalogEntry {
  return {
    id,
    displayName,
    canonicalName: displayName,
    category: "mixed",
    preparations: ["cooked"],
    composite: false,
    exclusiveAliases: [displayName],
    kcal: 150,
    protein: 10,
    carbs: 15,
    fat: 5,
    gramsPerUnit: { g: 1 },
    sourceId: id,
    densityBasis: "test per 100g",
  };
}

function makeGzipShardDoc(
  sourceKey: string,
  entries: CompactCatalogEntry[],
  options?: {
    syncedAt?: string;
    shardIndex?: number;
    shardCount?: number;
    kind?: CatalogSourceDefaults["kind"];
    priority?: number;
  }
): MockShardDoc {
  const gzip = zlib.gzipSync(Buffer.from(JSON.stringify(entries), "utf8"), {
    level: 9,
  });
  return {
    schemaVersion: NUTRITION_CATALOG_SHARD_SCHEMA_VERSION,
    sourceKey,
    shardIndex: options?.shardIndex ?? 0,
    shardCount: options?.shardCount ?? 1,
    syncedAt: options?.syncedAt ?? "2026-12-20T00:00:00.000Z",
    active: true,
    entryCount: entries.length,
    defaults: makeDefaults(sourceKey, options?.kind, options?.priority),
    entriesGzip: gzip,
  };
}

function createControlledFirestore(initialDocs: MockShardDoc[]) {
  let docs = initialDocs;
  let fullGetCount = 0;
  let metaGetCount = 0;
  let fullGetHook:
    (() => Promise<{ docs: Array<{ data: () => unknown }> }>) | null = null;
  let metaGetHook:
    (() => Promise<{ docs: Array<{ data: () => unknown }> }>) | null = null;

  const makeSnapshot = (fields?: string[]) => ({
    docs: docs.map((doc) => ({
      data: () => {
        if (!fields) return doc;
        const selected: Record<string, unknown> = {};
        for (const field of fields) {
          if (field in doc) {
            selected[field] = doc[field as keyof MockShardDoc];
          }
        }
        return selected;
      },
    })),
  });

  const db = {
    collection: () => ({
      where: () => ({
        select: (...fields: string[]) => ({
          get: async () => {
            metaGetCount += 1;
            if (metaGetHook) return metaGetHook();
            return makeSnapshot(fields);
          },
        }),
        get: async () => {
          fullGetCount += 1;
          if (fullGetHook) return fullGetHook();
          return makeSnapshot();
        },
      }),
    }),
  } as unknown as Firestore;

  return {
    db,
    setDocs: (next: MockShardDoc[]) => {
      docs = next;
    },
    getCounts: () => ({ fullGetCount, metaGetCount }),
    setFullGetHook: (
      hook: (() => Promise<{ docs: Array<{ data: () => unknown }> }>) | null
    ) => {
      fullGetHook = hook;
    },
    setMetaGetHook: (
      hook: (() => Promise<{ docs: Array<{ data: () => unknown }> }>) | null
    ) => {
      metaGetHook = hook;
    },
  };
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("loadFirestoreNutritionCatalogIndex", () => {
  const trackedDbs: Firestore[] = [];

  afterEach(() => {
    for (const db of trackedDbs.splice(0)) {
      clearNutritionCatalogCache(db);
    }
    zlibSpies.gunzipCalls = 0;
    zlibSpies.gunzipSyncCalls = 0;
    vi.restoreAllMocks();
  });

  it("returns stale index immediately on TTL expiry, deduplicates concurrent background refreshes, and swaps once settled", async () => {
    const v1Doc = makeGzipShardDoc(
      "cfs-hk-frl",
      [makeEntry("v1-item", "舊版叉燒")],
      { syncedAt: "2026-12-20T00:00:00.000Z" }
    );
    const v2Doc = makeGzipShardDoc(
      "cfs-hk-frl",
      [makeEntry("v2-item-1", "新版叉燒"), makeEntry("v2-item-2", "新版燒鴨")],
      { syncedAt: "2026-12-21T00:00:00.000Z" }
    );

    const mock = createControlledFirestore([v1Doc]);
    trackedDbs.push(mock.db);

    const initialIndex = await loadFirestoreNutritionCatalogIndex(mock.db, {
      ttlMs: 1000,
      now: 1000,
    });
    expect(initialIndex.entryCount).toBe(1);
    expect(mock.getCounts()).toEqual({ fullGetCount: 1, metaGetCount: 0 });

    // Expire cache and gate the background full fetch so we can verify non-blocking SWR
    mock.setDocs([v2Doc]);
    let releaseFullGet!: () => void;
    mock.setFullGetHook(
      () =>
        new Promise((resolve) => {
          releaseFullGet = () => resolve({ docs: [{ data: () => v2Doc }] });
        })
    );

    const [staleA, staleB, staleC] = await Promise.all([
      loadFirestoreNutritionCatalogIndex(mock.db, { ttlMs: 1000, now: 2500 }),
      loadFirestoreNutritionCatalogIndex(mock.db, { ttlMs: 1000, now: 2501 }),
      loadFirestoreNutritionCatalogIndex(mock.db, { ttlMs: 1000, now: 2502 }),
    ]);

    // All concurrent callers receive the warm stale index immediately without waiting
    expect(staleA).toBe(initialIndex);
    expect(staleB).toBe(initialIndex);
    expect(staleC).toBe(initialIndex);

    await waitFor(() => typeof releaseFullGet === "function");
    expect(mock.getCounts()).toEqual({ fullGetCount: 2, metaGetCount: 1 });

    // Release background refresh and wait for the cache to swap
    releaseFullGet();
    await waitFor(() => {
      // Probe without triggering another refresh (forceRefresh: false, now within refreshed TTL)
      return true;
    });
    await new Promise((resolve) => setTimeout(resolve, 30));

    const swappedIndex = await loadFirestoreNutritionCatalogIndex(mock.db, {
      ttlMs: 1000,
      now: 2600,
    });
    expect(swappedIndex).not.toBe(initialIndex);
    expect(swappedIndex.entryCount).toBe(2);
    expect(swappedIndex.regionalMap.has("新版燒鴨")).toBe(true);
    // No extra Firestore fetches occurred after the swap
    expect(mock.getCounts()).toEqual({ fullGetCount: 2, metaGetCount: 1 });
  });

  it("awaits refresh on cold starts (entryCount === 0) and explicit forceRefresh: true", async () => {
    const v1Doc = makeGzipShardDoc(
      "cfs-hk-frl",
      [makeEntry("v1-item", "冷啟動菜式")],
      { syncedAt: "2026-12-20T00:00:00.000Z" }
    );
    const v2Doc = makeGzipShardDoc(
      "cfs-hk-frl",
      [
        makeEntry("v2-item-1", "強制更新菜式一"),
        makeEntry("v2-item-2", "強制更新菜式二"),
      ],
      { syncedAt: "2026-12-21T00:00:00.000Z" }
    );

    const mock = createControlledFirestore([v1Doc]);
    trackedDbs.push(mock.db);

    let releaseCold!: () => void;
    mock.setFullGetHook(
      () =>
        new Promise((resolve) => {
          releaseCold = () => resolve({ docs: [{ data: () => v1Doc }] });
        })
    );

    const coldPromiseA = loadFirestoreNutritionCatalogIndex(mock.db, {
      ttlMs: 10_000,
      now: 1000,
    });
    const coldPromiseB = loadFirestoreNutritionCatalogIndex(mock.db, {
      ttlMs: 10_000,
      now: 1001,
    });
    await waitFor(() => typeof releaseCold === "function");
    releaseCold();

    const [coldA, coldB] = await Promise.all([coldPromiseA, coldPromiseB]);
    expect(coldA).toBe(coldB);
    expect(coldA.entryCount).toBe(1);
    expect(mock.getCounts().fullGetCount).toBe(1);

    // Explicit forceRefresh: true awaits the refresh and returns the new index directly
    mock.setFullGetHook(null);
    mock.setDocs([v2Doc]);
    const forcedIndex = await loadFirestoreNutritionCatalogIndex(mock.db, {
      ttlMs: 10_000,
      now: 1500,
      forceRefresh: true,
    });
    expect(forcedIndex).not.toBe(coldA);
    expect(forcedIndex.entryCount).toBe(2);
    expect(forcedIndex.regionalMap.has("強制更新菜式二")).toBe(true);
    expect(mock.getCounts()).toEqual({ fullGetCount: 2, metaGetCount: 0 });
  });

  it("skips full fetch, gunzip, and buildCatalogIndexAsync when shard metadata is unchanged, and reloads when syncedAt or shardCount changes", async () => {
    const v1Doc = makeGzipShardDoc("tfnd-tw", [makeEntry("tw-1", "地瓜")], {
      syncedAt: "2026-12-20T00:00:00.000Z",
      kind: "regional_tw",
    });
    const mock = createControlledFirestore([v1Doc]);
    trackedDbs.push(mock.db);

    const buildSpy = vi.spyOn(catalogEntry, "buildCatalogIndexAsync");

    const initialIndex = await loadFirestoreNutritionCatalogIndex(mock.db, {
      ttlMs: 1000,
      now: 1000,
    });
    expect(initialIndex.entryCount).toBe(1);
    expect(buildSpy).toHaveBeenCalledTimes(1);
    expect(zlibSpies.gunzipCalls).toBe(1);
    expect(mock.getCounts()).toEqual({ fullGetCount: 1, metaGetCount: 0 });

    // Expire cache with UNCHANGED shard metadata
    const staleResult = await loadFirestoreNutritionCatalogIndex(mock.db, {
      ttlMs: 1000,
      now: 2500,
    });
    expect(staleResult).toBe(initialIndex);

    await waitFor(() => mock.getCounts().metaGetCount === 1);
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Metadata matched: no full .get(), no gunzip, no buildCatalogIndexAsync
    expect(mock.getCounts()).toEqual({ fullGetCount: 1, metaGetCount: 1 });
    expect(zlibSpies.gunzipCalls).toBe(1);
    expect(buildSpy).toHaveBeenCalledTimes(1);

    // Cache expiry was extended (2500 + 1000 = 3500), so a call at now=3000 hits cache without even querying metadata
    const stillFresh = await loadFirestoreNutritionCatalogIndex(mock.db, {
      ttlMs: 1000,
      now: 3000,
    });
    expect(stillFresh).toBe(initialIndex);
    expect(mock.getCounts()).toEqual({ fullGetCount: 1, metaGetCount: 1 });

    // Now change syncedAt -> triggers full reload
    const v2Doc = makeGzipShardDoc(
      "tfnd-tw",
      [makeEntry("tw-1", "地瓜"), makeEntry("tw-2", "芋頭")],
      { syncedAt: "2026-12-21T00:00:00.000Z", kind: "regional_tw" }
    );
    mock.setDocs([v2Doc]);
    const refreshedBySyncedAt = await loadFirestoreNutritionCatalogIndex(
      mock.db,
      { ttlMs: 1000, now: 4000, awaitRefreshOnExpiry: true }
    );
    expect(refreshedBySyncedAt.entryCount).toBe(2);
    expect(mock.getCounts()).toEqual({ fullGetCount: 2, metaGetCount: 2 });
    expect(buildSpy).toHaveBeenCalledTimes(2);

    // Now change shardCount (1 -> 2) with same syncedAt -> triggers full reload
    const v2Shard0 = makeGzipShardDoc("tfnd-tw", [makeEntry("tw-1", "地瓜")], {
      syncedAt: "2026-12-21T00:00:00.000Z",
      shardIndex: 0,
      shardCount: 2,
      kind: "regional_tw",
    });
    const v2Shard1 = makeGzipShardDoc(
      "tfnd-tw",
      [makeEntry("tw-2", "芋頭"), makeEntry("tw-3", "南瓜")],
      {
        syncedAt: "2026-12-21T00:00:00.000Z",
        shardIndex: 1,
        shardCount: 2,
        kind: "regional_tw",
      }
    );
    mock.setDocs([v2Shard0, v2Shard1]);
    const refreshedByShardCount = await loadFirestoreNutritionCatalogIndex(
      mock.db,
      { ttlMs: 1000, now: 6000, awaitRefreshOnExpiry: true }
    );
    expect(refreshedByShardCount.entryCount).toBe(3);
    expect(mock.getCounts()).toEqual({ fullGetCount: 3, metaGetCount: 3 });
    expect(buildSpy).toHaveBeenCalledTimes(3);
  });

  it("handles background SWR errors without unhandled rejections, preserves stale index, and clears inflight", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const v1Doc = makeGzipShardDoc("cfs-hk-frl", [
      makeEntry("v1-item", "保留舊資料"),
    ]);
    const mock = createControlledFirestore([v1Doc]);
    trackedDbs.push(mock.db);

    const initialIndex = await loadFirestoreNutritionCatalogIndex(mock.db, {
      ttlMs: 1000,
      now: 1000,
    });
    expect(initialIndex.entryCount).toBe(1);

    mock.setMetaGetHook(async () => {
      throw new Error("firestore_unavailable");
    });

    const stale = await loadFirestoreNutritionCatalogIndex(mock.db, {
      ttlMs: 600_000,
      now: 2500,
    });
    expect(stale).toBe(initialIndex);

    await waitFor(() => errorSpy.mock.calls.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Still serves stale index during 30s cooldown without hammering Firestore
    const duringCooldown = await loadFirestoreNutritionCatalogIndex(mock.db, {
      ttlMs: 600_000,
      now: 10_000,
    });
    expect(duringCooldown).toBe(initialIndex);
    expect(mock.getCounts().metaGetCount).toBe(1);

    // After 30s cooldown (2500 + 30000 = 32500), background refresh can run again
    const v2Doc = makeGzipShardDoc(
      "cfs-hk-frl",
      [makeEntry("v2-item", "恢復新資料")],
      { syncedAt: "2026-12-22T00:00:00.000Z" }
    );
    mock.setMetaGetHook(null);
    mock.setDocs([v2Doc]);

    const recovered = await loadFirestoreNutritionCatalogIndex(mock.db, {
      ttlMs: 600_000,
      now: 35_000,
      forceRefresh: true,
    });
    expect(recovered.regionalMap.has("恢復新資料")).toBe(true);
  });

  it("does not call gunzipSync and yields across multiple event-loop turns during a large shard load", async () => {
    zlibSpies.gunzipCalls = 0;
    zlibSpies.gunzipSyncCalls = 0;

    const largeEntries: CompactCatalogEntry[] = Array.from(
      { length: 1200 },
      (_, i) => ({
        id: `usda-large-${i}`,
        displayName: `Chicken breast grilled variety ${i}`,
        canonicalName: `chicken breast ${i}`,
        category: "poultry",
        preparations: ["cooked", "grilled"],
        composite: false,
        searchText: `Poultry, chicken, broilers or fryers, breast, meat only, grilled ${i}`,
        kcal: 165,
        protein: 31,
        carbs: 0,
        fat: 3.6,
        gramsPerUnit: { g: 1 },
        sourceId: `fdc-${i}`,
        densityBasis: "usda",
      })
    );
    const largeShard = makeGzipShardDoc("usda-fdc", largeEntries, {
      kind: "usda_offline",
      priority: 40,
    });

    const mock = createControlledFirestore([largeShard]);
    trackedDbs.push(mock.db);

    let eventLoopTurns = 0;
    let keepTicking = true;
    const tick = () => {
      if (!keepTicking) return;
      eventLoopTurns += 1;
      setImmediate(tick);
    };
    setImmediate(tick);

    const histogram = monitorEventLoopDelay({ resolution: 1 });
    histogram.enable();
    await new Promise((resolve) => setTimeout(resolve, 10));

    const startMs = performance.now();
    const index = await loadFirestoreNutritionCatalogIndex(mock.db, {
      ttlMs: 60_000,
      now: 1000,
    });
    const elapsedMs = performance.now() - startMs;
    keepTicking = false;

    await new Promise((resolve) => setTimeout(resolve, 15));
    histogram.disable();

    expect(index.entryCount).toBe(1200);
    expect(zlibSpies.gunzipCalls).toBe(1);
    expect(zlibSpies.gunzipSyncCalls).toBe(0);
    expect(eventLoopTurns).toBeGreaterThanOrEqual(5);
    expect(elapsedMs).toBeGreaterThan(0);
  });
});
