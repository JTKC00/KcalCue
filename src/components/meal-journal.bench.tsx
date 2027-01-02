// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { bench, describe, vi } from "vitest";
import { createEditableFoodItems } from "@/lib/domain/editable-meal";
import { foodEstimateSchema } from "@/lib/domain/food-analysis";
import { dayCalories, mealCalories } from "@/lib/meals/calories";
import { dayNutrition, newDraft, type MealRecord } from "@/lib/meals/types";
import { LocalNutritionProvider } from "@/lib/nutrition/local-provider";
import { demoFoodAnalysis } from "@/lib/providers/food-vision/demo";

const benchFixture = vi.hoisted(() => ({
  callback: null as null | ((user: { uid: string; email: string }) => void),
  records: [] as MealRecord[],
}));

vi.mock("@/lib/firebase/client", () => ({
  cloudConfigured: () => true,
  hasEmailLink: () => false,
  signOut: vi.fn(),
  firebaseAuth: () => ({ currentUser: { uid: "bench-user" } }),
  onAuthStateChanged: (
    _auth: unknown,
    callback: typeof benchFixture.callback
  ) => {
    benchFixture.callback = callback;
    return () => {};
  },
}));

vi.mock("@/lib/meals/repository", () => ({
  RepositoryError: class extends Error {},
  MealRepository: class {
    list = async () => benchFixture.records;
    save = vi.fn();
    state = async () => ({
      remote: benchFixture.records,
      jobs: [],
      syncedAt: "2026-09-28T12:00:00.000Z",
    });
    sync = async () => ({ synced: 0, remaining: 0, conflicts: 0 });
  },
}));

vi.mock("@/lib/meals/cache", () => ({
  draftTabId: () => "bench-tab",
  prepareDraftTabId: async () => "bench-tab",
  localMeals: {
    read: async () => ({
      records: benchFixture.records,
      draft: null,
      syncedAt: "2026-09-28T12:00:00.000Z",
    }),
    write: vi.fn(),
    writeSnapshot: async () => {},
    clear: async () => {},
    listDrafts: async () => [],
    restoreDraft: vi.fn(),
  },
}));

vi.mock("./kcalcue-app", () => ({
  KcalCueApp: () => <div data-testid="mock-kcalcue-app" />,
}));

vi.mock("./pwa-controls", () => ({
  PwaControls: () => null,
}));

vi.mock("./firebase-account", () => ({
  Account: () => null,
}));

import { MealJournal } from "./meal-journal";

function buildDataset(dayCount: number, mealsPerDay: number): MealRecord[] {
  const provider = new LocalNutritionProvider();
  const templateItems = createEditableFoodItems(demoFoodAnalysis.foods).map(
    (item) => ({
      ...item,
      nutritionMatch: provider.resolve(foodEstimateSchema.parse(item)),
    })
  );
  const records: MealRecord[] = [];
  const start = new Date(2026, 8, 28, 12, 0, 0);
  const mealTypes = ["breakfast", "lunch", "afternoon_tea", "dinner"] as const;
  const times = ["08:15", "12:45", "16:10", "19:30"] as const;

  for (let d = 0; d < dayCount; d += 1) {
    const dt = new Date(start.getTime() - d * 24 * 60 * 60 * 1000);
    const date = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
    for (let m = 0; m < mealsPerDay; m += 1) {
      const items = templateItems.map((item, idx) => ({
        ...item,
        id: `bench-${d}-${m}-item-${idx}`,
      }));
      records.push({
        ...newDraft(),
        id: `bench-${d}-${m}`,
        date,
        time: times[m % times.length],
        mealType: mealTypes[m % mealTypes.length],
        mode: "live",
        analysis: structuredClone(demoFoodAnalysis),
        items,
        originalItems: items,
        userId: "bench-user",
        mutationId: `00000000-0000-4000-8000-${String(d * 10 + m).padStart(12, "0")}`,
        updatedAt: "2026-09-28T12:00:00.000Z",
      });
    }
  }
  return records;
}

const dataset90Days360Meals = buildDataset(90, 4);
const daysMap = new Map<string, MealRecord[]>();
for (const rec of dataset90Days360Meals) {
  const bucket = daysMap.get(rec.date) ?? [];
  bucket.push(rec);
  daysMap.set(rec.date, bucket);
}
const groupedDays = [...daysMap.values()];

describe("90-day / 360-meal nutrition aggregation benchmark", () => {
  bench(
    "aggregate dayNutrition + dayCalories + mealCalories across 90 days (360 meals)",
    () => {
      for (const meals of groupedDays) {
        dayNutrition(meals);
        dayCalories(meals);
        for (const meal of meals) {
          mealCalories(meal);
        }
      }
    },
    { iterations: 20, warmupIterations: 3, time: 0 }
  );
});

describe("90-day / 360-meal MealJournal History re-render benchmark", () => {
  bench(
    "unrelated state update on History tab with 90 days (360 meals)",
    () => {
      const deleteBtn = document.querySelector<HTMLButtonElement>(
        ".meal-row button.danger"
      );
      if (!deleteBtn) throw new Error("delete button not found");
      fireEvent.click(deleteBtn);
      const cancelBtn = document.querySelector<HTMLButtonElement>(
        '[role="alertdialog"] button.button-secondary'
      );
      if (!cancelBtn) throw new Error("cancel button not found");
      fireEvent.click(cancelBtn);
    },
    {
      iterations: 10,
      warmupIterations: 2,
      time: 0,
      setup: async (_task, mode) => {
        if (
          mode !== "warmup" &&
          document.querySelectorAll(".meal-row").length >= 360
        ) {
          return;
        }
        cleanup();
        benchFixture.records = dataset90Days360Meals;
        vi.stubGlobal(
          "fetch",
          vi.fn(async () => new Response(JSON.stringify({ ok: true })))
        );
        render(<MealJournal initialProviderMode="live" />);
        await act(async () => {
          benchFixture.callback?.({
            uid: "bench-user",
            email: "bench@example.com",
          });
        });
        const historyBtn = document.querySelector<HTMLButtonElement>(
          'nav[aria-label="主導覽"] button[aria-label="歷史"]'
        );
        if (!historyBtn) throw new Error("History button not found");
        fireEvent.click(historyBtn);
        await waitFor(() => {
          if (document.querySelectorAll(".meal-row").length < 360) {
            throw new Error("history not rendered yet");
          }
        });
      },
      teardown: (_task, mode) => {
        if (mode === "run") {
          cleanup();
          vi.unstubAllGlobals();
        }
      },
    }
  );
});
