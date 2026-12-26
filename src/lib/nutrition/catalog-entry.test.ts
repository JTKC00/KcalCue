import { describe, expect, it } from "vitest";
import {
  NUTRITION_CATALOG_SHARD_SCHEMA_VERSION,
  buildCatalogIndex,
  buildCatalogIndexAsync,
  resolveFromCatalogIndex,
  stripBrandAliases,
  type CatalogSourceDefaults,
  type CompactCatalogEntry,
  type FirestoreCatalogShard,
} from "./catalog-entry";

function makeDefaults(
  overrides: Partial<CatalogSourceDefaults> & {
    sourceKey: string;
    kind: CatalogSourceDefaults["kind"];
  }
): CatalogSourceDefaults {
  return {
    priority: 50,
    provider: "kcalcue-reference",
    sourceLabel: overrides.sourceKey,
    attribution: `${overrides.sourceKey} attribution`,
    dataNotice: `${overrides.sourceKey} notice`,
    brandAliases: [],
    retrievedAt: "2026-12-20",
    ...overrides,
  };
}

function makeShard(
  defaults: CatalogSourceDefaults,
  entries: CompactCatalogEntry[],
  overrides: Partial<FirestoreCatalogShard> = {}
): FirestoreCatalogShard {
  return {
    schemaVersion: NUTRITION_CATALOG_SHARD_SCHEMA_VERSION,
    sourceKey: defaults.sourceKey,
    shardIndex: 0,
    shardCount: 1,
    syncedAt: "2026-12-20T00:00:00.000Z",
    active: true,
    defaults,
    entries,
    ...overrides,
  };
}

describe("catalog-entry indexing and brand alias caching", () => {
  it("buildCatalogIndexAsync produces a CatalogIndex deeply equivalent to buildCatalogIndex across all 5 source kinds", async () => {
    const shards: FirestoreCatalogShard[] = [
      makeShard(
        makeDefaults({
          sourceKey: "mcdonalds-hk",
          kind: "branded",
          priority: 100,
          brandAliases: ["mcdonalds", "mcdonald's", "麥當勞", "m記"],
        }),
        [
          {
            id: "mcd-big-mac",
            displayName: "巨無霸",
            canonicalName: "big mac",
            category: "bread",
            preparations: ["cooked"],
            composite: true,
            exclusiveAliases: ["巨無霸", "big mac"],
            brandedAliases: ["漢堡包", "hamburger"],
            kcal: 257,
            protein: 12.2,
            carbs: 20.5,
            fat: 14.1,
            gramsPerUnit: { g: 1, piece: 215 },
            sourceId: "mcd-1",
            densityBasis: "official",
          },
        ]
      ),
      makeShard(
        makeDefaults({
          sourceKey: "openfoodfacts-hktw",
          kind: "packaged_branded",
          priority: 90,
        }),
        [
          {
            id: "off-vitasoy-soy",
            displayName: "維他奶原味豆奶",
            canonicalName: "soy milk",
            category: "dairy",
            preparations: ["unknown"],
            composite: false,
            itemBrandAliases: ["vitasoy", "vita", "維他奶", "維他"],
            barcode: "4891028162011",
            searchText: "Vitasoy 維他奶 Original Soy Milk",
            kcal: 54,
            protein: 3.0,
            carbs: 6.2,
            fat: 1.9,
            gramsPerUnit: { g: 1, ml: 1.03 },
            sourceId: "off-1",
            densityBasis: "label",
          },
          {
            id: "off-vitasoy-low-sugar",
            displayName: "維他奶低糖豆奶",
            canonicalName: "low sugar soy milk",
            category: "dairy",
            preparations: ["unknown"],
            composite: false,
            itemBrandAliases: ["vitasoy", "維他奶"],
            barcode: "4891028162028",
            searchText: "Vitasoy 維他奶 Low Sugar Soy Milk",
            kcal: 38,
            protein: 3.0,
            carbs: 3.1,
            fat: 1.5,
            gramsPerUnit: { g: 1, ml: 1.03 },
            sourceId: "off-2",
            densityBasis: "label",
          },
        ]
      ),
      makeShard(
        makeDefaults({
          sourceKey: "cfs-hk-frl",
          kind: "regional_hk",
          priority: 80,
        }),
        [
          {
            id: "cfs-char-siu",
            displayName: "叉燒",
            canonicalName: "char siu",
            category: "pork",
            preparations: ["cooked", "grilled"],
            composite: false,
            exclusiveAliases: ["叉燒", "char siu"],
            kcal: 280,
            protein: 24,
            carbs: 11,
            fat: 15,
            gramsPerUnit: { g: 1 },
            sourceId: "cfs-1",
            densityBasis: "cfs",
          },
        ]
      ),
      makeShard(
        makeDefaults({
          sourceKey: "tfnd-tw",
          kind: "regional_tw",
          priority: 75,
        }),
        [
          {
            id: "tfnd-sweet-potato",
            displayName: "地瓜",
            canonicalName: "sweet potato",
            category: "vegetable",
            preparations: ["raw", "steamed", "cooked"],
            composite: false,
            exclusiveAliases: ["地瓜", "番薯", "sweet potato"],
            kcal: 112,
            protein: 1.4,
            carbs: 26.2,
            fat: 0.2,
            gramsPerUnit: { g: 1 },
            sourceId: "tfnd-1",
            densityBasis: "tfnd",
          },
        ]
      ),
      makeShard(
        makeDefaults({
          sourceKey: "usda-fdc",
          kind: "usda_offline",
          priority: 40,
        }),
        [
          {
            id: "usda-chicken-breast",
            displayName:
              "Chicken, broilers or fryers, breast, meat only, roasted",
            canonicalName: "chicken breast",
            category: "poultry",
            preparations: ["cooked", "grilled"],
            composite: false,
            searchText:
              "Chicken, broilers or fryers, breast, meat only, roasted",
            kcal: 165,
            protein: 31,
            carbs: 0,
            fat: 3.6,
            gramsPerUnit: { g: 1 },
            sourceId: "fdc-171477",
            densityBasis: "usda",
          },
        ]
      ),
      makeShard(
        makeDefaults({
          sourceKey: "inactive-source",
          kind: "regional_hk",
          priority: 10,
        }),
        [
          {
            id: "inactive-item",
            displayName: "不應載入",
            canonicalName: "inactive",
            category: "mixed",
            preparations: ["cooked"],
            composite: false,
            exclusiveAliases: ["不應載入"],
            kcal: 100,
            protein: 5,
            carbs: 10,
            fat: 3,
            gramsPerUnit: { g: 1 },
            sourceId: "inactive-1",
            densityBasis: "test",
          },
        ],
        { active: false }
      ),
    ];

    let yieldCount = 0;
    const syncIndex = buildCatalogIndex(shards);
    const asyncIndex = await buildCatalogIndexAsync(shards, {
      chunkSize: 1,
      yieldFn: async () => {
        yieldCount += 1;
        await new Promise((resolve) => setImmediate(resolve));
      },
    });

    expect(yieldCount).toBeGreaterThanOrEqual(5);
    expect(asyncIndex).toEqual(syncIndex);
    expect(asyncIndex.entryCount).toBe(6);

    const sampleFood = {
      id: "f1",
      displayName: "巨無霸",
      normalizedName: "big mac",
      identityLevel: "dish" as const,
      portionMin: 1,
      portionMax: 1,
      unit: "piece" as const,
      recognitionConfidence: 0.95,
      portionConfidence: 0.9,
      uncertaintyReasons: [],
    };
    expect(resolveFromCatalogIndex(sampleFood, asyncIndex, null)).toEqual(
      resolveFromCatalogIndex(sampleFood, syncIndex, null)
    );
  });

  it("stripBrandAliases produces identical results across repeated calls with cached regex patterns", () => {
    const aliases = ["Vitasoy", "Vita", "7-Eleven", "維他奶", "7仔"];

    const first = stripBrandAliases(
      "Vitasoy 維他奶 Original Soy Milk",
      aliases
    );
    const second = stripBrandAliases(
      "Vitasoy 維他奶 Original Soy Milk",
      aliases
    );
    const asciiBoundary = stripBrandAliases(
      "Revitalize Vita Lemon Tea",
      aliases
    );
    const mixedStart = stripBrandAliases("7仔 飯糰", aliases);

    expect(first).toBe("original soy milk");
    expect(second).toBe(first);
    expect(asciiBoundary).toBe("revitalize lemon tea");
    expect(mixedStart).toBe("飯糰");
  });
});
