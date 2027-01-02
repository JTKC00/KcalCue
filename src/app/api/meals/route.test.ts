import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const authorize = vi.fn();
vi.mock("@/lib/server/auth", async (original) => ({
  ...(await original<typeof import("@/lib/server/auth")>()),
  authenticated: (...args: unknown[]) => authorize(...args),
}));
vi.mock("@/lib/firebase/meals", async (original) => ({
  ...(await original<typeof import("@/lib/firebase/meals")>()),
  previousMeal: vi.fn(),
  commitMeal: vi.fn(),
  listMeals: vi.fn(),
  listMealPage: vi.fn(),
}));
vi.mock("@/lib/server/env", () => ({ getNutritionApiKey: vi.fn(() => null) }));
vi.mock("@/lib/server/durable-nutrition-quota", () => ({
  reserveHourlyUsdaCall: vi.fn(),
}));
vi.mock("@/lib/server/meal-lookup-attempt", () => ({
  claimMealLookupAttempt: vi.fn(),
  releaseMealLookupAttempt: vi.fn(),
}));

import {
  commitMeal,
  listMealPage,
  listMeals,
  previousMeal,
} from "@/lib/firebase/meals";
import { getNutritionApiKey } from "@/lib/server/env";
import { reserveHourlyUsdaCall } from "@/lib/server/durable-nutrition-quota";
import {
  claimMealLookupAttempt,
  releaseMealLookupAttempt,
} from "@/lib/server/meal-lookup-attempt";
import { copy } from "@/content/zh-HK";
import {
  LOW_FAT_MILK_UNCALCULATED_REASON,
  PHOTO_GENERIC_MILK_CONFIRMATION_REASON,
  PLANT_MILK_CONTRADICTION_REASON,
} from "@/lib/nutrition/negative-rules";
import { dayCalories, mealCalories } from "@/lib/meals/calories";
import { oatMilkCartonPhotoAnalysis } from "@/lib/nutrition/oat-milk-photo.fixture";
import {
  oatPackagingWholeMilkChoiceAnalysis,
  productionGlassMilkUnknownAnalysis,
  wholeMilkChoiceStillDish,
} from "@/lib/nutrition/photo-milk-prod-qa.fixture";
import { clearUsdaCache } from "@/lib/nutrition/usda";
import { LocalNutritionProvider } from "@/lib/nutrition/local-provider";
import type { NutritionMatch } from "@/lib/nutrition/types";
import {
  CURRENT_MEAL_SCHEMA_VERSION,
  type MealRecord,
} from "@/lib/meals/types";
import { HttpError } from "@/lib/server/auth";
import { GET, POST } from "./route";
import { DELETE } from "./[id]/route";
import { accountPath } from "@/lib/firebase/admin";
import type { Firestore } from "firebase-admin/firestore";

const meal = {
  id: "11111111-1111-4111-8111-111111111111",
  mutationId: "22222222-2222-4222-8222-222222222222",
  version: 0,
  date: "2026-09-26",
  time: "12:00",
  timezone: "Asia/Hong_Kong",
  mealType: "lunch",
  mode: "manual",
  analysis: null,
  photoPath: null,
  items: [
    {
      id: "banana",
      displayName: "香蕉",
      normalizedName: "banana",
      identityLevel: "ingredient",
      portionMin: 100,
      portionMax: 120,
      originalPortionMin: 100,
      originalPortionMax: 120,
      unit: "g",
      recognitionConfidence: 0.9,
      portionConfidence: 0.8,
      uncertaintyReasons: [],
    },
  ],
};

function jsonRequest(body: string) {
  return new Request("http://localhost/api/meals", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
}

describe("GET /api/meals revision reads", () => {
  beforeEach(() => {
    authorize.mockReset();
    vi.mocked(listMeals)
      .mockReset()
      .mockResolvedValue([meal as unknown as MealRecord]);
    vi.mocked(listMealPage)
      .mockReset()
      .mockResolvedValue({ records: [meal as unknown as MealRecord] });
  });

  it("returns existing meals when the account revision document is absent", async () => {
    const get = vi.fn().mockResolvedValue({ data: () => undefined });
    authorize.mockResolvedValue({
      db: { doc: () => ({ get }) },
      user: { id: "qa-user" },
    });

    const response = await GET(
      new Request("http://localhost/api/meals?since=empty")
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      records: [meal],
      revision: "empty",
    });
    expect(listMeals).toHaveBeenCalledOnce();
  });

  it("keeps the unchanged-revision shortcut when a revision exists", async () => {
    const get = vi
      .fn()
      .mockResolvedValue({ data: () => ({ revision: "rev-1" }) });
    authorize.mockResolvedValue({
      db: { doc: () => ({ get }) },
      user: { id: "qa-user" },
    });

    const response = await GET(
      new Request("http://localhost/api/meals?since=rev-1")
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ revision: "rev-1" });
    expect(listMeals).not.toHaveBeenCalled();
  });

  it("rejects a legacy full read if its revision changes during the query", async () => {
    const get = vi
      .fn()
      .mockResolvedValueOnce({ data: () => ({ revision: "rev-1" }) })
      .mockResolvedValueOnce({ data: () => ({ revision: "rev-2" }) });
    authorize.mockResolvedValue({
      db: { doc: () => ({ get }) },
      user: { id: "qa-user" },
    });
    const response = await GET(new Request("http://localhost/api/meals"));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: { code: "snapshot_changed" },
    });
    expect(listMeals).toHaveBeenCalledOnce();
  });

  it("checks the account revision around a bounded page", async () => {
    const get = vi
      .fn()
      .mockResolvedValue({ data: () => ({ revision: "rev-1" }) });
    authorize.mockResolvedValue({
      db: { doc: () => ({ get }) },
      user: { id: "qa-user" },
    });
    vi.mocked(listMealPage).mockResolvedValue({
      records: [meal as unknown as MealRecord],
      nextCursor: meal.id,
    });

    const response = await GET(
      new Request("http://localhost/api/meals?paged=1")
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      records: [meal],
      revision: "rev-1",
      nextCursor: meal.id,
    });
    expect(get).toHaveBeenCalledTimes(2);
    expect(listMealPage).toHaveBeenCalledWith(
      expect.anything(),
      "qa-user",
      undefined
    );
    expect(listMeals).not.toHaveBeenCalled();
  });

  it.each([
    "?paged=1&cursor=bad&revision=rev-1",
    `?paged=1&cursor=${meal.id}`,
    "?paged=1&revision=rev-1",
  ])("rejects an invalid paged cursor request: %s", async (query) => {
    authorize.mockResolvedValue({ db: {}, user: { id: "qa-user" } });
    const response = await GET(
      new Request(`http://localhost/api/meals${query}`)
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: { code: "invalid_request" },
    });
    expect(listMealPage).not.toHaveBeenCalled();
  });

  it("rejects a revision change before a continuation read", async () => {
    const get = vi
      .fn()
      .mockResolvedValue({ data: () => ({ revision: "rev-2" }) });
    authorize.mockResolvedValue({
      db: { doc: () => ({ get }) },
      user: { id: "qa-user" },
    });
    const response = await GET(
      new Request(
        `http://localhost/api/meals?paged=1&cursor=${meal.id}&revision=rev-1`
      )
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: { code: "snapshot_changed" },
    });
    expect(listMealPage).not.toHaveBeenCalled();
  });

  it("rejects a revision change during the page query", async () => {
    const get = vi
      .fn()
      .mockResolvedValueOnce({ data: () => ({ revision: "rev-1" }) })
      .mockResolvedValueOnce({ data: () => ({ revision: "rev-2" }) });
    authorize.mockResolvedValue({
      db: { doc: () => ({ get }) },
      user: { id: "qa-user" },
    });
    const response = await GET(
      new Request("http://localhost/api/meals?paged=1")
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: { code: "snapshot_changed" },
    });
  });

  it("reads a paged collection when the revision is empty even if since matches", async () => {
    const get = vi.fn().mockResolvedValue({ data: () => undefined });
    authorize.mockResolvedValue({
      db: { doc: () => ({ get }) },
      user: { id: "qa-user" },
    });
    const response = await GET(
      new Request("http://localhost/api/meals?paged=1&since=empty")
    );
    expect(await response.json()).toEqual({
      records: [meal],
      revision: "empty",
    });
    expect(listMeals).toHaveBeenCalledOnce();
    expect(listMealPage).not.toHaveBeenCalled();
  });
});

describe("POST /api/meals bounded input", () => {
  beforeEach(() => {
    authorize
      .mockReset()
      .mockResolvedValue({ db: {}, user: { id: "qa-user" } });
    vi.mocked(getNutritionApiKey).mockReset().mockReturnValue(null);
    vi.mocked(reserveHourlyUsdaCall)
      .mockReset()
      .mockResolvedValue({ allowed: true, retryAfterSeconds: 0 });
    vi.mocked(claimMealLookupAttempt)
      .mockReset()
      .mockResolvedValue({ state: "claimed", token: "test-token" });
    vi.mocked(releaseMealLookupAttempt).mockReset().mockResolvedValue(true);
    vi.mocked(previousMeal).mockReset().mockResolvedValue(undefined);
    vi.mocked(commitMeal)
      .mockReset()
      .mockImplementation(async (_db, _userId, record) => ({
        record: {
          ...record,
          updatedAt: "2026-09-26T00:00:00.000Z",
        },
        revision: "rev-next",
        previousRevision: "rev-prev",
      }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    clearUsdaCache();
    vi.restoreAllMocks();
  });

  it("persists a valid meal with the existing ownership and version behavior", async () => {
    const response = await POST(jsonRequest(JSON.stringify(meal)));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(body.record).toMatchObject({
      id: meal.id,
      userId: "qa-user",
      version: 1,
      mutationId: meal.mutationId,
    });
    expect(commitMeal).toHaveBeenCalledOnce();
    expect(body.record.items[0].nutritionMatch.includedInTotal).toBe(true);
  });

  it("saves a suspected milk row out of the total and reads the confirmed row back", async () => {
    const whole = {
      displayName: "全脂牛奶",
      normalizedName: "whole milk",
      identityLevel: "ingredient" as const,
      portionMin: 250,
      portionMax: 250,
      unit: "ml" as const,
      recognitionConfidence: 0.8,
      portionConfidence: 0.7,
      uncertaintyReasons: [] as string[],
      entrySource: "photo" as const,
    };
    const saved = await POST(
      jsonRequest(
        JSON.stringify({
          ...meal,
          mode: "live",
          analysis: null,
          items: [
            {
              ...whole,
              id: "milk-kept",
              originalPortionMin: 250,
              originalPortionMax: 250,
            },
            {
              ...whole,
              id: "milk-extra",
              originalPortionMin: 250,
              originalPortionMax: 250,
              suspectedDuplicateMilk: true,
            },
          ],
        })
      )
    );
    expect(saved.status).toBe(200);
    const record = (await saved.json()).record as MealRecord;
    expect(record.items).toHaveLength(2);
    expect(record.items[0].suspectedDuplicateMilk).toBeUndefined();
    expect(record.items[0].nutritionMatch?.includedInTotal).toBe(true);
    expect(record.items[1].suspectedDuplicateMilk).toBe(true);
    expect(record.items[1].nutritionMatch?.includedInTotal).toBe(false);

    vi.mocked(listMeals).mockResolvedValueOnce([record]);
    authorize.mockResolvedValueOnce({
      db: {
        doc: () => ({
          get: async () => ({ data: () => ({ revision: "rev-1" }) }),
        }),
      },
      user: { id: "qa-user" },
    });
    const listed = await GET(new Request("http://localhost/api/meals"));
    expect(listed.status).toBe(200);
    const listedItems = (await listed.json()).records[0]
      .items as MealRecord["items"];
    expect(listedItems[1].suspectedDuplicateMilk).toBe(true);

    vi.mocked(previousMeal).mockResolvedValueOnce({
      record: {
        ...record,
        schemaVersion: CURRENT_MEAL_SCHEMA_VERSION,
        photoRef: null,
        journalNote: record.journalNote ?? null,
      },
      deleted: false,
    } as never);
    const confirmed = { ...record.items[1] };
    delete confirmed.suspectedDuplicateMilk;
    const followUp = await POST(
      jsonRequest(
        JSON.stringify({
          ...meal,
          mode: "live",
          version: record.version,
          mutationId: "33333333-3333-4333-8333-333333333333",
          items: [record.items[0], confirmed],
        })
      )
    );
    expect(followUp.status).toBe(200);
    const updated = (await followUp.json()).record as MealRecord;
    expect(updated.items).toHaveLength(2);
    expect(
      updated.items.every((item) => item.suspectedDuplicateMilk == null)
    ).toBe(true);
    expect(
      updated.items.every((item) => item.nutritionMatch?.includedInTotal)
    ).toBe(true);
  });

  it("re-resolves nutrition and preserves complete calorie coverage when confirming duplicate milk with journalNote: null", async () => {
    const whole = {
      displayName: "全脂牛奶",
      normalizedName: "whole milk",
      identityLevel: "ingredient" as const,
      portionMin: 250,
      portionMax: 250,
      unit: "ml" as const,
      recognitionConfidence: 0.8,
      portionConfidence: 0.7,
      uncertaintyReasons: [] as string[],
      entrySource: "photo" as const,
    };
    const saved = await POST(
      jsonRequest(
        JSON.stringify({
          ...meal,
          mode: "live",
          analysis: null,
          journalNote: null,
          items: [
            {
              ...whole,
              id: "milk-kept",
              originalPortionMin: 250,
              originalPortionMax: 250,
            },
            {
              ...whole,
              id: "milk-extra",
              originalPortionMin: 250,
              originalPortionMax: 250,
              suspectedDuplicateMilk: true,
            },
          ],
        })
      )
    );
    expect(saved.status).toBe(200);
    const record = (await saved.json()).record as MealRecord;
    expect(record.items[0].nutritionMatch?.includedInTotal).toBe(true);
    expect(record.items[1].suspectedDuplicateMilk).toBe(true);
    expect(record.items[1].nutritionMatch?.includedInTotal).toBe(false);

    vi.mocked(previousMeal).mockResolvedValueOnce({
      record: {
        ...record,
        schemaVersion: CURRENT_MEAL_SCHEMA_VERSION,
        photoRef: null,
        journalNote: null,
      },
      deleted: false,
    } as never);
    const confirmed = { ...record.items[1] };
    delete confirmed.suspectedDuplicateMilk;
    const followUp = await POST(
      jsonRequest(
        JSON.stringify({
          ...meal,
          mode: "live",
          version: record.version,
          mutationId: "33333333-3333-4333-8333-333333333333",
          journalNote: null,
          items: [record.items[0], confirmed],
        })
      )
    );
    expect(followUp.status).toBe(200);
    const updated = (await followUp.json()).record as MealRecord;
    expect(updated.items).toHaveLength(2);
    expect(updated.items[1].suspectedDuplicateMilk).toBeUndefined();
    expect(
      updated.items.every(
        (item) => item.nutritionMatch?.includedInTotal === true
      )
    ).toBe(true);
    const calories = mealCalories(updated);
    expect(calories.coverage).toBe("complete");
    expect(calories.source).toBe("reference");
    expect(calories.range).not.toBeNull();
    expect(calories.range!.min).toBeGreaterThan(0);
    expect(calories.range!.max).toBeGreaterThanOrEqual(calories.range!.min);
  });

  it("reuses previous nutrition matches when journalNote and milk flags are unchanged", async () => {
    vi.mocked(getNutritionApiKey).mockReturnValue("test-only-key");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const pendingMilk = {
      id: "milk-extra",
      displayName: "全脂牛奶",
      normalizedName: "whole milk",
      identityLevel: "ingredient" as const,
      portionMin: 250,
      portionMax: 250,
      originalPortionMin: 250,
      originalPortionMax: 250,
      unit: "ml" as const,
      recognitionConfidence: 0.8,
      portionConfidence: 0.7,
      uncertaintyReasons: [] as string[],
      entrySource: "photo" as const,
      suspectedDuplicateMilk: true as const,
    };
    const unknownItem = {
      ...meal.items[0],
      id: "unknown",
      displayName: "mystery food",
      normalizedName: "mystery food",
      identityLevel: "ingredient" as const,
      unit: "g" as const,
    };
    const local = new LocalNutritionProvider();
    const pendingMatch = local.resolve(pendingMilk);
    const unknownMatch = local.resolve(unknownItem);
    expect(pendingMatch.includedInTotal).toBe(false);
    expect(unknownMatch.includedInTotal).toBe(false);

    const previous: MealRecord = {
      ...(meal as unknown as MealRecord),
      mode: "live",
      version: 1,
      mutationId: "33333333-3333-4333-8333-333333333333",
      userId: "qa-user",
      updatedAt: "2026-10-07T00:00:00.000Z",
      schemaVersion: CURRENT_MEAL_SCHEMA_VERSION,
      createdAt: "2026-10-07T00:00:00.000Z",
      photoRef: null,
      journalNote: "舊備註",
      analysisProvenance: null,
      originalItems: [pendingMilk, unknownItem],
      items: [
        { ...pendingMilk, nutritionMatch: pendingMatch },
        { ...unknownItem, nutritionMatch: unknownMatch },
      ],
    };
    vi.mocked(previousMeal).mockResolvedValueOnce({
      deleted: false,
      version: 1,
      mutationId: previous.mutationId,
      record: previous,
    });

    const response = await POST(
      jsonRequest(
        JSON.stringify({
          ...meal,
          mode: "live",
          version: 1,
          mutationId: "44444444-4444-4444-8444-444444444444",
          journalNote: null,
          items: [pendingMilk, unknownItem],
        })
      )
    );

    expect(response.status).toBe(200);
    expect(reserveHourlyUsdaCall).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    const saved = (await response.json()).record as MealRecord;
    expect(saved.items[0].suspectedDuplicateMilk).toBe(true);
    expect(saved.items[0].nutritionMatch).toEqual(pendingMatch);
    expect(saved.items[1].nutritionMatch).toEqual(unknownMatch);
  });

  it("recomputes a saved USDA gram match after a unit edit without another provider call", async () => {
    const localMatch = new LocalNutritionProvider().resolve({
      ...meal.items[0],
      identityLevel: "ingredient",
      unit: "g",
    });
    const oldMatch: NutritionMatch = {
      ...localMatch,
      profile: {
        ...localMatch.profile!,
        id: "usda-test",
        gramsPerUnit: { g: 1 },
        source: { ...localMatch.profile!.source, provider: "usda-fdc" },
      },
    };
    expect(oldMatch.includedInTotal).toBe(true);
    vi.mocked(getNutritionApiKey).mockReturnValue("test-only-key");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.mocked(previousMeal).mockResolvedValue({
      deleted: false,
      version: 1,
      mutationId: "33333333-3333-4333-8333-333333333333",
      record: {
        ...meal,
        mutationId: "33333333-3333-4333-8333-333333333333",
        version: 1,
        items: [{ ...meal.items[0], nutritionMatch: oldMatch }],
      } as unknown as MealRecord,
    });
    const response = await POST(
      jsonRequest(
        JSON.stringify({
          ...meal,
          version: 1,
          items: [{ ...meal.items[0], unit: "ml" }],
        })
      )
    );
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.record.items[0].nutritionMatch.includedInTotal).toBe(false);
    expect(body.record.items[0].nutritionMatch.profile).toBeNull();
    expect(reserveHourlyUsdaCall).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(commitMeal).toHaveBeenCalledOnce();
  });

  it.each([
    {
      admission: { allowed: false, retryAfterSeconds: 30 },
      label: "exhausted",
    },
    { admission: new Error("quota storage unavailable"), label: "unavailable" },
  ])(
    "saves honest unresolved coverage when USDA budget is $label",
    async ({ admission }) => {
      vi.mocked(getNutritionApiKey).mockReturnValue("test-only-key");
      if (admission instanceof Error)
        vi.mocked(reserveHourlyUsdaCall).mockRejectedValue(admission);
      else vi.mocked(reserveHourlyUsdaCall).mockResolvedValue(admission);
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      const liveMeal = {
        ...meal,
        mode: "live",
        items: [
          {
            ...meal.items[0],
            id: "unknown",
            displayName: "mystery food",
            normalizedName: "mystery food",
          },
        ],
      };
      const response = await POST(jsonRequest(JSON.stringify(liveMeal)));
      const body = await response.json();
      expect(response.status).toBe(200);
      expect(body.record.items[0].nutritionMatch.includedInTotal).toBe(false);
      expect(body.record.items[0].nutritionMatch.profile).toBeNull();
      expect(body.record.items[0].nutritionMatch.reasons).toContain(
        copy.nutritionLookupFailed
      );
      expect(commitMeal).toHaveBeenCalledOnce();
      expect(reserveHourlyUsdaCall).toHaveBeenCalledOnce();
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it.each(["ml", "piece", "bowl", "cup"] as const)(
    "saves an unknown %s portion without a futile USDA quota reservation or fetch",
    async (unit) => {
      vi.mocked(getNutritionApiKey).mockReturnValue("test-only-key");
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      const liveMeal = {
        ...meal,
        mode: "live",
        items: [
          {
            ...meal.items[0],
            id: "unknown",
            displayName: "mystery food",
            normalizedName: "mystery food",
            unit,
          },
        ],
      };

      const response = await POST(jsonRequest(JSON.stringify(liveMeal)));
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.record.items[0].nutritionMatch.profile).toBeNull();
      expect(body.record.items[0].nutritionMatch.includedInTotal).toBe(false);
      expect(commitMeal).toHaveBeenCalledOnce();
      expect(reserveHourlyUsdaCall).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it("does not repeat nutrition lookup work for a note-only edit", async () => {
    vi.mocked(getNutritionApiKey).mockReturnValue("test-only-key");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const item = {
      ...meal.items[0],
      id: "unknown",
      displayName: "mystery food",
      normalizedName: "mystery food",
      identityLevel: "ingredient" as const,
      unit: "g" as const,
    };
    const unresolved = new LocalNutritionProvider().resolve(item);
    expect(unresolved.includedInTotal).toBe(false);
    const previous: MealRecord = {
      ...(meal as unknown as MealRecord),
      mode: "live",
      version: 1,
      mutationId: "33333333-3333-4333-8333-333333333333",
      userId: "qa-user",
      updatedAt: "2026-10-07T00:00:00.000Z",
      schemaVersion: CURRENT_MEAL_SCHEMA_VERSION,
      createdAt: "2026-10-07T00:00:00.000Z",
      photoRef: null,
      journalNote: "舊備註",
      analysisProvenance: null,
      originalItems: [item],
      items: [{ ...item, nutritionMatch: unresolved }],
    };
    vi.mocked(previousMeal).mockResolvedValue({
      deleted: false,
      version: 1,
      mutationId: previous.mutationId,
      record: previous,
    });

    const response = await POST(
      jsonRequest(
        JSON.stringify({
          ...meal,
          mode: "live",
          version: 1,
          mutationId: "44444444-4444-4444-8444-444444444444",
          items: [item],
          journalNote: "新備註",
        })
      )
    );

    expect(response.status).toBe(200);
    expect(reserveHourlyUsdaCall).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    const candidate = vi.mocked(commitMeal).mock.calls[0][2] as MealRecord;
    expect(candidate.journalNote).toBe("新備註");
    expect(candidate.items[0].nutritionMatch).toEqual(unresolved);
  });

  it("changes the durable mutation fingerprint when only the journal note changes", async () => {
    const first = await POST(
      jsonRequest(
        JSON.stringify({
          ...meal,
          journalNote: "第一版",
        })
      )
    );
    expect(first.status).toBe(200);
    const firstFingerprint = vi
      .mocked(claimMealLookupAttempt)
      .mock.calls.at(-1)?.[1].fingerprint;

    const second = await POST(
      jsonRequest(
        JSON.stringify({
          ...meal,
          journalNote: "第二版",
        })
      )
    );
    expect(second.status).toBe(200);
    const secondFingerprint = vi
      .mocked(claimMealLookupAttempt)
      .mock.calls.at(-1)?.[1].fingerprint;

    expect(firstFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(secondFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(secondFingerprint).not.toBe(firstFingerprint);
  });

  it("keeps a concurrent same-mutation save retryable before any USDA request", async () => {
    vi.mocked(getNutritionApiKey).mockReturnValue("test-only-key");
    vi.mocked(claimMealLookupAttempt).mockResolvedValue({
      state: "busy",
      retryAfterSeconds: 20,
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const liveMeal = {
      ...meal,
      mode: "live",
      items: [
        {
          ...meal.items[0],
          id: "unknown",
          displayName: "mystery food",
          normalizedName: "mystery food",
        },
      ],
    };
    const response = await POST(jsonRequest(JSON.stringify(liveMeal)));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: { code: "operation_in_progress" },
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(reserveHourlyUsdaCall).not.toHaveBeenCalled();
    expect(commitMeal).not.toHaveBeenCalled();
  });

  it("saves a lease-expired retry with unresolved coverage and no second provider call", async () => {
    vi.mocked(getNutritionApiKey).mockReturnValue("test-only-key");
    vi.mocked(claimMealLookupAttempt).mockResolvedValue({
      state: "fallback",
      token: "retry-token",
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const liveMeal = {
      ...meal,
      mode: "live",
      items: [
        {
          ...meal.items[0],
          id: "unknown",
          displayName: "mystery food",
          normalizedName: "mystery food",
        },
      ],
    };
    const response = await POST(jsonRequest(JSON.stringify(liveMeal)));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.record.items[0].nutritionMatch.includedInTotal).toBe(false);
    expect(body.record.items[0].nutritionMatch.reasons).toContain(
      copy.nutritionLookupFailed
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(reserveHourlyUsdaCall).not.toHaveBeenCalled();
    expect(commitMeal).toHaveBeenCalledOnce();
    expect(releaseMealLookupAttempt).toHaveBeenCalledOnce();
  });

  it("does not send a contradictory dairy label to USDA when saving a live meal", async () => {
    clearUsdaCache();
    vi.mocked(getNutritionApiKey).mockReturnValue("test-only-key");
    const fetchMock = vi.fn<(input: RequestInfo | URL) => Promise<Response>>(
      async () => Response.json({ foods: [] })
    );
    vi.stubGlobal("fetch", fetchMock);
    const dairy = {
      ...meal.items[0],
      id: "fresh-milk",
      displayName: "鮮奶",
      normalizedName: "fresh milk",
      identityLevel: "ingredient" as const,
      notes: "oat",
    };
    const lowFat = {
      ...meal.items[0],
      id: "low-fat-milk",
      displayName: "低脂奶",
      normalizedName: "low-fat milk",
      identityLevel: "ingredient" as const,
      visibleIngredients: ["soy milk"],
    };
    const mystery = {
      ...meal.items[0],
      id: "mystery",
      displayName: "mystery food",
      normalizedName: "mystery food",
      identityLevel: "ingredient" as const,
    };
    const response = await POST(
      jsonRequest(
        JSON.stringify({
          ...meal,
          mode: "live",
          items: [dairy, lowFat, mystery],
        })
      )
    );
    const body = await response.json();
    const queries = fetchMock.mock.calls.map(
      (call) => new URL(String(call[0])).searchParams.get("query") ?? ""
    );

    expect(response.status).toBe(200);
    expect(queries).toEqual(["mystery food"]);
    expect(reserveHourlyUsdaCall).toHaveBeenCalledOnce();
    expect(body.record.items[0].nutritionMatch.includedInTotal).toBe(false);
    expect(body.record.items[0].nutritionMatch.reasons[0]).toBe(
      PLANT_MILK_CONTRADICTION_REASON
    );
    expect(body.record.items[0].nutritionMatch.reasons).not.toContain(
      copy.nutritionLookupFailed
    );
    expect(body.record.items[1].nutritionMatch.reasons[0]).toBe(
      PLANT_MILK_CONTRADICTION_REASON
    );
    expect(body.record.items[2].nutritionMatch.reasons).not.toContain(
      PLANT_MILK_CONTRADICTION_REASON
    );
    expect(commitMeal).toHaveBeenCalledOnce();
  });

  it("does not send 熱牛奶 with an oat-milk note to USDA when saving a live meal", async () => {
    clearUsdaCache();
    vi.mocked(getNutritionApiKey).mockReturnValue("test-only-key");
    const fetchMock = vi.fn<(input: RequestInfo | URL) => Promise<Response>>(
      async () => Response.json({ foods: [] })
    );
    vi.stubGlobal("fetch", fetchMock);
    const hotMilk = {
      ...meal.items[0],
      id: "hot-milk",
      displayName: "熱牛奶",
      normalizedName: "hot milk",
      identityLevel: "ingredient" as const,
      notes: "燕麥奶",
    };
    const mystery = {
      ...meal.items[0],
      id: "mystery",
      displayName: "mystery food",
      normalizedName: "mystery food",
      identityLevel: "ingredient" as const,
    };
    const response = await POST(
      jsonRequest(
        JSON.stringify({
          ...meal,
          mode: "live",
          items: [hotMilk, mystery],
        })
      )
    );
    const body = await response.json();
    const queries = fetchMock.mock.calls.map(
      (call) => new URL(String(call[0])).searchParams.get("query") ?? ""
    );

    expect(response.status).toBe(200);
    expect(queries).toEqual(["mystery food"]);
    expect(reserveHourlyUsdaCall).toHaveBeenCalledOnce();
    expect(body.record.items[0].nutritionMatch.includedInTotal).toBe(false);
    expect(body.record.items[0].nutritionMatch.reasons[0]).toBe(
      PLANT_MILK_CONTRADICTION_REASON
    );
    expect(body.record.items[0].nutritionMatch.reasons).not.toContain(
      copy.nutritionLookupFailed
    );
    expect(body.record.items[1].nutritionMatch.reasons).not.toContain(
      PLANT_MILK_CONTRADICTION_REASON
    );
    expect(commitMeal).toHaveBeenCalledOnce();
  });

  it("uses the meal note as plant-milk evidence when 熱牛奶 has no item note", async () => {
    clearUsdaCache();
    vi.mocked(getNutritionApiKey).mockReturnValue("test-only-key");
    const fetchMock = vi.fn<(input: RequestInfo | URL) => Promise<Response>>(
      async () => Response.json({ foods: [] })
    );
    vi.stubGlobal("fetch", fetchMock);
    const hotMilk = {
      ...meal.items[0],
      id: "hot-milk",
      displayName: "熱牛奶",
      normalizedName: "hot milk",
      identityLevel: "ingredient" as const,
      unit: "ml" as const,
      portionMin: 250,
      portionMax: 350,
      originalPortionMin: 250,
      originalPortionMax: 350,
    };
    const response = await POST(
      jsonRequest(
        JSON.stringify({
          ...meal,
          mode: "live",
          journalNote: "這杯是燕麥奶",
          items: [hotMilk],
        })
      )
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(body.record.journalNote).toBe("這杯是燕麥奶");
    expect(body.record.items[0].notes).toBeUndefined();
    expect(body.record.items[0].nutritionMatch.profile).toBeNull();
    expect(body.record.items[0].nutritionMatch.reasons[0]).toBe(
      PLANT_MILK_CONTRADICTION_REASON
    );
    expect(commitMeal).toHaveBeenCalledOnce();
  });

  it("blocks dairy milk from an oat-milk photo even though the item is named 牛奶", async () => {
    clearUsdaCache();
    vi.mocked(getNutritionApiKey).mockReturnValue("test-only-key");
    const fetchMock = vi.fn<(input: RequestInfo | URL) => Promise<Response>>(
      async () => Response.json({ foods: [] })
    );
    vi.stubGlobal("fetch", fetchMock);
    const drink = oatMilkCartonPhotoAnalysis.foods[0];
    const response = await POST(
      jsonRequest(
        JSON.stringify({
          ...meal,
          mode: "live",
          analysis: oatMilkCartonPhotoAnalysis,
          items: [
            {
              ...drink,
              id: "oat-carton",
              originalPortionMin: drink.portionMin,
              originalPortionMax: drink.portionMax,
            },
          ],
        })
      )
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(body.record.items[0].nutritionMatch.profile).toBeNull();
    expect(body.record.items[0].nutritionMatch.reasons[0]).toBe(
      PLANT_MILK_CONTRADICTION_REASON
    );
  });

  it("does not send a photo labelled only 牛奶 to USDA whole milk", async () => {
    clearUsdaCache();
    vi.mocked(getNutritionApiKey).mockReturnValue("test-only-key");
    const fetchMock = vi.fn<(input: RequestInfo | URL) => Promise<Response>>(
      async () => Response.json({ foods: [] })
    );
    vi.stubGlobal("fetch", fetchMock);
    const response = await POST(
      jsonRequest(
        JSON.stringify({
          ...meal,
          mode: "live",
          analysis: {
            analysisStatus: "success",
            foods: [
              {
                displayName: "牛奶",
                normalizedName: "milk",
                identityLevel: "ingredient",
                portionMin: 250,
                portionMax: 250,
                unit: "ml",
                recognitionConfidence: 0.7,
                portionConfidence: 0.4,
                uncertaintyReasons: ["未能讀到紙盒上的種類。"],
              },
            ],
            uncertaintyReasons: ["紙盒飲品的種類未能確認。"],
            visibleEvidence: ["一盒飲品。"],
            estimatedInformation: [],
            unknownInformation: ["紙盒上的品牌未能讀到。"],
          },
          items: [
            {
              ...meal.items[0],
              id: "photo-milk",
              displayName: "牛奶",
              normalizedName: "milk",
              identityLevel: "ingredient",
              unit: "ml",
              portionMin: 250,
              portionMax: 250,
              originalPortionMin: 250,
              originalPortionMax: 250,
              entrySource: "photo",
              uncertaintyReasons: ["未能讀到紙盒上的種類。"],
            },
          ],
        })
      )
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(body.record.items[0].nutritionMatch.profile).toBeNull();
    expect(body.record.items[0].nutritionMatch.includedInTotal).toBe(false);
    expect(body.record.items[0].nutritionMatch.reasons[0]).toBe(
      PHOTO_GENERIC_MILK_CONFIRMATION_REASON
    );
  });

  it.each(["oat", "soy"] as const)(
    "saves a %s chooser selection with its own included reference",
    async (choice) => {
      const response = await POST(
        jsonRequest(
          JSON.stringify({
            ...meal,
            mode: "live",
            analysis: productionGlassMilkUnknownAnalysis,
            items: [
              {
                ...productionGlassMilkUnknownAnalysis.foods[0],
                id: "plant-choice",
                portionMin: 250,
                portionMax: 250,
                originalPortionMin: 250,
                originalPortionMax: 250,
                entrySource: "photo",
                userMilkTypeChoice: choice,
              },
            ],
          })
        )
      );
      const body = await response.json();
      expect(response.status).toBe(200);
      expect(body.record.items[0].userMilkTypeChoice).toBe(choice);
      expect(body.record.items[0].nutritionMatch.profile.id).toBe(
        choice === "oat" ? "oat-milk" : "unsweetened-soy-milk"
      );
      expect(body.record.items[0].nutritionMatch.includedInTotal).toBe(true);
    }
  );

  it("counts an explicit 全脂牛奶 choice when the model filed the drink as a dish", async () => {
    clearUsdaCache();
    vi.mocked(getNutritionApiKey).mockReturnValue("test-only-key");
    const fetchMock = vi.fn<(input: RequestInfo | URL) => Promise<Response>>(
      async () => Response.json({ foods: [] })
    );
    vi.stubGlobal("fetch", fetchMock);
    const response = await POST(
      jsonRequest(
        JSON.stringify({
          ...meal,
          mode: "live",
          analysis: oatPackagingWholeMilkChoiceAnalysis,
          items: [
            {
              ...wholeMilkChoiceStillDish,
              id: "chosen-whole-milk",
              originalPortionMin: 250,
              originalPortionMax: 250,
              entrySource: "photo",
              userMilkTypeChoice: "whole",
            },
          ],
        })
      )
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(body.record.items[0].userMilkTypeChoice).toBe("whole");
    expect(body.record.items[0].nutritionMatch.profile.id).toBe("whole-milk");
    expect(body.record.items[0].nutritionMatch.includedInTotal).toBe(true);
    expect(body.record.items[0].nutritionMatch.coverageReason).not.toBe(
      "UNKNOWN_DISH"
    );
  });

  it("counts 全脂牛奶 at 250 ml for the production glass even when the model left it a dish", async () => {
    clearUsdaCache();
    vi.mocked(getNutritionApiKey).mockReturnValue("test-only-key");
    const fetchMock = vi.fn<(input: RequestInfo | URL) => Promise<Response>>(
      async () => Response.json({ foods: [] })
    );
    vi.stubGlobal("fetch", fetchMock);
    const source = productionGlassMilkUnknownAnalysis.foods[0];
    const response = await POST(
      jsonRequest(
        JSON.stringify({
          ...meal,
          mode: "live",
          analysis: productionGlassMilkUnknownAnalysis,
          items: [
            {
              ...source,
              id: "production-glass",
              displayName: "全脂牛奶",
              normalizedName: "全脂牛奶",
              identityLevel: "dish",
              portionMin: 250,
              portionMax: 250,
              originalPortionMin: 250,
              originalPortionMax: 250,
              entrySource: "photo",
              userMilkTypeChoice: "whole",
            },
          ],
        })
      )
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(body.record.items[0].userMilkTypeChoice).toBe("whole");
    expect(body.record.items[0].nutritionMatch.profile.id).toBe("whole-milk");
    expect(body.record.items[0].nutritionMatch.includedInTotal).toBe(true);
    expect(body.record.items[0].nutritionMatch.coverageReason).not.toBe(
      "UNKNOWN_DISH"
    );
    expect(body.record.items[0].nutritionMatch.identity.canonicalName).not.toBe(
      "mixed-dish"
    );
  });

  it("keeps a model 全脂牛奶 label blocked when the carton says oat milk", async () => {
    clearUsdaCache();
    vi.mocked(getNutritionApiKey).mockReturnValue("test-only-key");
    const fetchMock = vi.fn<(input: RequestInfo | URL) => Promise<Response>>(
      async () => Response.json({ foods: [] })
    );
    vi.stubGlobal("fetch", fetchMock);
    const response = await POST(
      jsonRequest(
        JSON.stringify({
          ...meal,
          mode: "live",
          analysis: oatPackagingWholeMilkChoiceAnalysis,
          items: [
            {
              ...wholeMilkChoiceStillDish,
              id: "model-whole-milk",
              notes: "紙盒標示燕麥奶",
              originalPortionMin: 250,
              originalPortionMax: 250,
              entrySource: "photo",
            },
          ],
        })
      )
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(body.record.items[0].userMilkTypeChoice).toBeUndefined();
    expect(body.record.items[0].nutritionMatch.profile).toBeNull();
    expect(body.record.items[0].nutritionMatch.includedInTotal).toBe(false);
    expect(body.record.items[0].nutritionMatch.reasons[0]).toBe(
      PLANT_MILK_CONTRADICTION_REASON
    );
  });

  it.each([undefined, "8"])(
    "cancels actual oversized JSON before parsing with content-length %s",
    async (contentLength) => {
      const cancel = vi.fn();
      let pulls = 0;
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pulls++;
            controller.enqueue(new Uint8Array(pulls === 1 ? 1 : 450_000));
          },
          cancel,
        },
        { highWaterMark: 0 }
      );
      const headers = new Headers({ "content-type": "application/json" });
      if (contentLength !== undefined)
        headers.set("content-length", contentLength);
      const request = new Request("http://localhost/api/meals", {
        method: "POST",
        headers,
        body: stream,
        duplex: "half",
      } as RequestInit);
      const parse = vi.spyOn(JSON, "parse");
      const response = await POST(request);

      expect(parse).not.toHaveBeenCalled();
      parse.mockRestore();
      expect(response.status).toBe(413);
      expect(await response.json()).toEqual({
        error: { code: "invalid_request" },
      });
      expect(cancel).toHaveBeenCalledOnce();
      expect(pulls).toBe(2);
      expect(previousMeal).not.toHaveBeenCalled();
      expect(commitMeal).not.toHaveBeenCalled();
    }
  );

  it("keeps the 150,000-character allowance for UTF-8 JSON", async () => {
    const empty = JSON.stringify({ ...meal, padding: "" });
    const text = JSON.stringify({
      ...meal,
      padding: "飯".repeat(150_000 - empty.length),
    });
    expect(text.length).toBe(150_000);
    expect(new TextEncoder().encode(text).length).toBeGreaterThan(400_000);

    const response = await POST(jsonRequest(text));

    expect(response.status).toBe(200);
    expect(commitMeal).toHaveBeenCalledOnce();
  });

  it("still rejects decoded text above the existing character limit", async () => {
    const empty = JSON.stringify({ ...meal, padding: "" });
    const text = JSON.stringify({
      ...meal,
      padding: "a".repeat(150_001 - empty.length),
    });
    const response = await POST(jsonRequest(text));

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({
      error: { code: "invalid_request" },
    });
    expect(commitMeal).not.toHaveBeenCalled();
  });

  it("returns a controlled error for malformed JSON", async () => {
    const response = await POST(jsonRequest('{"private-input":'));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: { code: "invalid_request" },
    });
    expect(commitMeal).not.toHaveBeenCalled();
  });

  it("returns a controlled error for an interrupted input stream", async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("private transport details"));
      },
    });
    const response = await POST(
      new Request("http://localhost/api/meals", {
        method: "POST",
        body: stream,
        duplex: "half",
      } as RequestInit)
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: { code: "invalid_request" },
    });
    expect(commitMeal).not.toHaveBeenCalled();
  });

  it("checks authentication before reading the meal body", async () => {
    authorize.mockRejectedValueOnce(new HttpError(401, "login_required"));
    const request = jsonRequest(JSON.stringify(meal));
    const getReader = vi.spyOn(request.body!, "getReader");
    const response = await POST(request);

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: { code: "login_required" },
    });
    expect(getReader).not.toHaveBeenCalled();
    expect(commitMeal).not.toHaveBeenCalled();
  });

  it("refreshes a legacy v0.1.4 unresolved low-fat milk record on re-save while preserving valid manual calories and unrelated cached items", async () => {
    clearUsdaCache();
    vi.mocked(getNutritionApiKey).mockReturnValue("test-only-key");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const lowFatItem = {
      ...meal.items[0],
      id: "legacy-low-fat",
      displayName: "低脂牛奶",
      normalizedName: "low-fat milk",
      identityLevel: "ingredient" as const,
      portionMin: 250,
      portionMax: 250,
      originalPortionMin: 250,
      originalPortionMax: 250,
      unit: "ml" as const,
      entrySource: "photo" as const,
      userMilkTypeChoice: "low-fat" as const,
    };
    const otherUnresolvedItem = {
      ...meal.items[0],
      id: "legacy-mystery",
      displayName: "mystery food",
      normalizedName: "mystery food",
      identityLevel: "ingredient" as const,
      unit: "g" as const,
    };
    const legacyLowFatUnresolved: NutritionMatch = {
      profile: null,
      confidence: "low",
      matchType: "unresolved",
      reasons: [LOW_FAT_MILK_UNCALCULATED_REASON],
      identity: new LocalNutritionProvider().resolve(lowFatItem).identity,
      includedInTotal: false,
      coverageReason: "INSUFFICIENT_COVERAGE",
    };
    const legacyMysteryUnresolved: NutritionMatch = {
      profile: null,
      confidence: "low",
      matchType: "unresolved",
      reasons: ["cached mystery unresolved"],
      identity: new LocalNutritionProvider().resolve(otherUnresolvedItem)
        .identity,
      includedInTotal: false,
      coverageReason: "INSUFFICIENT_COVERAGE",
    };

    const previous: MealRecord = {
      ...(meal as unknown as MealRecord),
      mode: "live",
      version: 1,
      mutationId: "33333333-3333-4333-8333-333333333333",
      userId: "qa-user",
      updatedAt: "2026-12-09T00:00:00.000Z",
      schemaVersion: CURRENT_MEAL_SCHEMA_VERSION,
      createdAt: "2026-12-09T00:00:00.000Z",
      photoRef: null,
      journalNote: "舊備註",
      analysisProvenance: null,
      calorieCorrection: { kcal: 400, source: "user" },
      originalItems: [lowFatItem, otherUnresolvedItem],
      items: [
        { ...lowFatItem, nutritionMatch: legacyLowFatUnresolved },
        { ...otherUnresolvedItem, nutritionMatch: legacyMysteryUnresolved },
      ],
    };
    vi.mocked(previousMeal).mockResolvedValue({
      deleted: false,
      version: 1,
      mutationId: previous.mutationId,
      record: previous,
    });

    // Save 1: journalNote present with unchanged calorieBasis (reusePreviousNutrition === true) + valid manual 400 kcal ->
    // refreshes legacy unresolved low-fat milk without dropping manual correction or re-calling USDA for mystery food.
    const withManual = await POST(
      jsonRequest(
        JSON.stringify({
          ...meal,
          mode: "live",
          version: 1,
          mutationId: "44444444-4444-4444-8444-444444444444",
          journalNote: "舊備註",
          calorieCorrection: { kcal: 400 },
          items: [lowFatItem, otherUnresolvedItem],
        })
      )
    );
    const withManualBody = await withManual.json();
    expect(withManual.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(reserveHourlyUsdaCall).not.toHaveBeenCalled();
    expect(withManualBody.record.items[0].nutritionMatch.includedInTotal).toBe(
      true
    );
    expect(withManualBody.record.items[0].nutritionMatch.profile.id).toBe(
      "low-fat-milk"
    );
    expect(withManualBody.record.items[1].nutritionMatch).toEqual(
      legacyMysteryUnresolved
    );
    expect(withManualBody.record.calorieCorrection).toEqual({
      kcal: 400,
      source: "user",
    });

    // Save 2: legacy single low-fat milk meal with no manual override updates mealCalories & dayCalories on save/read-back.
    vi.mocked(previousMeal).mockResolvedValue({
      deleted: false,
      version: 1,
      mutationId: "55555555-5555-4555-8555-555555555555",
      record: {
        ...previous,
        mutationId: "55555555-5555-4555-8555-555555555555",
        calorieCorrection: null,
        originalItems: [lowFatItem],
        items: [{ ...lowFatItem, nutritionMatch: legacyLowFatUnresolved }],
      },
    });
    const withoutManual = await POST(
      jsonRequest(
        JSON.stringify({
          ...meal,
          mode: "live",
          version: 1,
          mutationId: "66666666-6666-4666-8666-666666666666",
          calorieCorrection: null,
          items: [lowFatItem],
        })
      )
    );
    const saved = (await withoutManual.json()).record as MealRecord;
    expect(withoutManual.status).toBe(200);
    expect(saved.items[0].nutritionMatch?.profile?.id).toBe("low-fat-milk");
    expect(saved.items[0].nutritionMatch?.includedInTotal).toBe(true);
    expect(mealCalories(saved)).toMatchObject({
      source: "reference",
      coverage: "complete",
      range: { min: 105, max: 130 },
    });
    expect(dayCalories([saved])).toMatchObject({
      range: { min: 105, max: 130 },
      isPartial: false,
    });
  });

  it("blocks unconfirmed uncertain dairy fat milk from USDA live lookup on meal save", async () => {
    clearUsdaCache();
    vi.mocked(getNutritionApiKey).mockReturnValue("test-only-key");
    const fetchMock = vi.fn(async () => Response.json({ foods: [] }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await POST(
      jsonRequest(
        JSON.stringify({
          ...meal,
          mode: "live",
          items: [
            {
              ...meal.items[0],
              id: "uncertain-fat-milk",
              displayName: "全脂牛奶",
              normalizedName: "whole milk",
              identityLevel: "ingredient",
              unit: "g",
              entrySource: "photo",
              notes: "可能是全脂或低脂牛奶",
            },
          ],
        })
      )
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(reserveHourlyUsdaCall).not.toHaveBeenCalled();
    expect(body.record.items[0].nutritionMatch.profile).toBeNull();
    expect(body.record.items[0].nutritionMatch.includedInTotal).toBe(false);
    expect(body.record.items[0].nutritionMatch.reasons[0]).toBe(
      PHOTO_GENERIC_MILK_CONFIRMATION_REASON
    );
  });
});

function createMockTransactionDb(
  uid: string,
  initialDocs: Record<string, Record<string, unknown>>
) {
  const docs = new Map<string, Record<string, unknown>>(
    Object.entries(initialDocs).map(([k, v]) => [k, structuredClone(v)])
  );
  const ops: Array<{ type: "get" | "set"; path: string }> = [];

  const docRef = (path: string) => ({
    path,
    id: path.split("/").at(-1)!,
    get: async () => {
      ops.push({ type: "get", path });
      const data = docs.get(path);
      return {
        exists: data !== undefined,
        id: path.split("/").at(-1)!,
        data: () => (data ? structuredClone(data) : undefined),
      };
    },
    set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => {
      ops.push({ type: "set", path });
      const prev = opts?.merge ? (docs.get(path) ?? {}) : {};
      docs.set(path, { ...prev, ...structuredClone(data) });
    },
  });

  const db = {
    doc: (path: string) => docRef(path),
    collection: (colPath: string) => ({
      doc: (id: string) => docRef(`${colPath}/${id}`),
    }),
    runTransaction: async <T>(
      fn: (tx: {
        get: (
          ref: ReturnType<typeof docRef>
        ) => ReturnType<ReturnType<typeof docRef>["get"]>;
        set: (
          ref: ReturnType<typeof docRef>,
          data: Record<string, unknown>,
          opts?: { merge?: boolean }
        ) => void;
      }) => Promise<T>
    ) => {
      let wrote = false;
      const writes: Array<() => Promise<void>> = [];
      const tx = {
        get: (ref: ReturnType<typeof docRef>) => {
          if (wrote)
            throw new Error(
              "Firestore transactions require all reads before writes"
            );
          return ref.get();
        },
        set: (
          ref: ReturnType<typeof docRef>,
          data: Record<string, unknown>,
          opts?: { merge?: boolean }
        ) => {
          wrote = true;
          writes.push(() => ref.set(data, opts));
        },
      };
      const result = await fn(tx);
      for (const write of writes) await write();
      return result;
    },
  } as unknown as Firestore;

  return {
    db,
    ops,
    accountRevision: () =>
      docs.get(accountPath(uid))?.revision as string | undefined,
  };
}

describe("POST /api/meals and DELETE /api/meals/[id] revision responses", () => {
  beforeEach(() => {
    authorize
      .mockReset()
      .mockResolvedValue({ db: {}, user: { id: "qa-user" } });
    vi.mocked(getNutritionApiKey).mockReset().mockReturnValue(null);
    vi.mocked(claimMealLookupAttempt)
      .mockReset()
      .mockResolvedValue({ state: "claimed", token: "test-token" });
    vi.mocked(releaseMealLookupAttempt).mockReset().mockResolvedValue(true);
    vi.mocked(previousMeal).mockReset().mockResolvedValue(undefined);
    vi.mocked(commitMeal).mockReset();
  });

  it("returns revision and previousRevision from POST /api/meals on mutating writes", async () => {
    vi.mocked(commitMeal).mockImplementation(async (_db, _uid, record) => ({
      record: { ...record, updatedAt: "2026-09-26T00:00:00.000Z" },
      revision: "rev-2",
      previousRevision: "rev-1",
    }));

    const response = await POST(jsonRequest(JSON.stringify(meal)));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.record).toMatchObject({ id: meal.id, version: 1 });
    expect(body.revision).toBe("rev-2");
    expect(body.previousRevision).toBe("rev-1");
  });

  it("omits previousRevision from POST /api/meals on preflight and transaction idempotent retries", async () => {
    const existingRecord = {
      ...meal,
      userId: "qa-user",
      version: 1,
      schemaVersion: CURRENT_MEAL_SCHEMA_VERSION,
      photoRef: null,
      journalNote: null,
      originalItems: meal.items,
      updatedAt: "2026-09-26T00:00:00.000Z",
    } as unknown as MealRecord;

    // Preflight idempotent retry
    vi.mocked(previousMeal).mockResolvedValueOnce({
      deleted: false,
      version: 1,
      mutationId: meal.mutationId,
      record: existingRecord,
    });
    const preflightRes = await POST(jsonRequest(JSON.stringify(meal)));
    const preflightBody = await preflightRes.json();
    expect(preflightRes.status).toBe(200);
    expect(preflightBody.record).toEqual(existingRecord);
    expect(preflightBody).not.toHaveProperty("previousRevision");

    // Transaction-level idempotent retry
    vi.mocked(previousMeal).mockResolvedValueOnce(undefined);
    vi.mocked(commitMeal).mockResolvedValueOnce({
      record: existingRecord,
      revision: "rev-1",
    });
    const txRes = await POST(jsonRequest(JSON.stringify(meal)));
    const txBody = await txRes.json();
    expect(txRes.status).toBe(200);
    expect(txBody.record).toEqual(existingRecord);
    expect(txBody.revision).toBe("rev-1");
    expect(txBody).not.toHaveProperty("previousRevision");
  });

  it("returns revision and previousRevision from DELETE /api/meals/[id] on mutating delete and omits previousRevision on idempotent tombstone retry", async () => {
    const uid = "qa-user";
    const mealDocPath = `${accountPath(uid)}/meals/${meal.id}`;
    const deleteMutationId = "33333333-3333-4333-8333-333333333333";
    const store = createMockTransactionDb(uid, {
      [accountPath(uid)]: { revision: "rev-1" },
      [mealDocPath]: {
        deleted: false,
        version: 1,
        mutationId: meal.mutationId,
        record: {
          ...meal,
          userId: uid,
          version: 1,
          schemaVersion: CURRENT_MEAL_SCHEMA_VERSION,
          photoRef: null,
          journalNote: null,
          originalItems: meal.items,
          updatedAt: "2026-09-26T00:00:00.000Z",
        },
      },
    });
    authorize.mockResolvedValue({ db: store.db, user: { id: uid } });

    const firstRes = await DELETE(
      new Request(
        `http://localhost/api/meals/${meal.id}?version=1&mutationId=${deleteMutationId}`,
        { method: "DELETE" }
      ),
      { params: Promise.resolve({ id: meal.id }) }
    );
    const firstBody = await firstRes.json();
    expect(firstRes.status).toBe(200);
    expect(firstBody.ok).toBe(true);
    expect(firstBody.previousRevision).toBe("rev-1");
    expect(typeof firstBody.revision).toBe("string");
    expect(firstBody.revision).not.toBe("rev-1");
    expect(store.accountRevision()).toBe(firstBody.revision);

    // Verify accountPath was read before any writes in the transaction
    const firstSetIdx = store.ops.findIndex((op) => op.type === "set");
    const accountGetIdx = store.ops.findIndex(
      (op) => op.type === "get" && op.path === accountPath(uid)
    );
    expect(accountGetIdx).toBeGreaterThanOrEqual(0);
    expect(accountGetIdx).toBeLessThan(firstSetIdx);

    // Idempotent retry on existing tombstone does not rotate revision and omits previousRevision
    const retryRes = await DELETE(
      new Request(
        `http://localhost/api/meals/${meal.id}?version=1&mutationId=${deleteMutationId}`,
        { method: "DELETE" }
      ),
      { params: Promise.resolve({ id: meal.id }) }
    );
    const retryBody = await retryRes.json();
    expect(retryRes.status).toBe(200);
    expect(retryBody).toEqual({ ok: true, revision: firstBody.revision });
    expect(retryBody).not.toHaveProperty("previousRevision");
    expect(store.accountRevision()).toBe(firstBody.revision);
  });

  it("commitMeal transaction captures empty previousRevision when absent and omits previousRevision on idempotent retry", async () => {
    const actualMeals = await vi.importActual<
      typeof import("@/lib/firebase/meals")
    >("@/lib/firebase/meals");
    const uid = "qa-user";
    const store = createMockTransactionDb(uid, {});

    const candidate = {
      ...meal,
      userId: uid,
      version: 1,
      originalItems: meal.items,
      analysis: null,
      analysisProvenance: null,
      journalNote: null,
    } as unknown as Omit<MealRecord, "updatedAt">;

    const first = await actualMeals.commitMeal(store.db, uid, candidate, 0);
    expect(first.previousRevision).toBe("empty");
    expect(typeof first.revision).toBe("string");
    expect(first.revision).not.toBe("empty");
    expect(store.accountRevision()).toBe(first.revision);

    const retry = await actualMeals.commitMeal(store.db, uid, candidate, 0);
    expect(retry.record).toEqual(first.record);
    expect(retry.revision).toBe(first.revision);
    expect(retry).not.toHaveProperty("previousRevision");
    expect(store.accountRevision()).toBe(first.revision);
  });
});
