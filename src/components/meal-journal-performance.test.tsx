// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEditableFoodItems } from "@/lib/domain/editable-meal";
import {
  foodAnalysisSchema,
  type FoodAnalysis,
} from "@/lib/domain/food-analysis";
import { dayCalories, mealCalories } from "@/lib/meals/calories";
import { dayNutrition, newDraft, type MealRecord } from "@/lib/meals/types";
import { NutritionService } from "@/lib/nutrition/service";
import { demoFoodAnalysis } from "@/lib/providers/food-vision/demo";

const fixture = vi.hoisted(() => ({
  callback: null as null | ((user: { uid: string; email: string }) => void),
  list: vi.fn(),
  save: vi.fn(),
  write: vi.fn(),
  sync: vi.fn(),
  syncedAt: {} as Record<string, string | null>,
  uid: "perf-user",
}));

vi.mock("@/lib/firebase/client", () => ({
  cloudConfigured: () => true,
  hasEmailLink: () => false,
  signOut: vi.fn(),
  firebaseAuth: () => ({ currentUser: { uid: fixture.uid } }),
  onAuthStateChanged: (_auth: unknown, callback: typeof fixture.callback) => {
    fixture.callback = callback;
    return () => {};
  },
}));

vi.mock("@/lib/meals/repository", () => ({
  RepositoryError: class extends Error {},
  MealRepository: class {
    list = fixture.list;
    save = fixture.save;
    state = async (uid: string) => ({
      remote: await fixture.list(uid),
      jobs: [],
      syncedAt: fixture.syncedAt[uid] ?? null,
    });
    sync = fixture.sync;
  },
}));

vi.mock("@/lib/meals/cache", () => ({
  draftTabId: () => "perf-tab",
  prepareDraftTabId: async () => "perf-tab",
  localMeals: {
    read: async () => ({
      records: [],
      draft: null,
      syncedAt: null,
    }),
    write: fixture.write,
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

function makeLiveRecord(
  index: number,
  date: string,
  analysis: FoodAnalysis | null = structuredClone(demoFoodAnalysis)
): MealRecord {
  const items = createEditableFoodItems(demoFoodAnalysis.foods);
  return {
    ...newDraft(),
    id: `meal-${index}`,
    date,
    time: `${String(8 + (index % 12)).padStart(2, "0")}:${String((index * 7) % 60).padStart(2, "0")}`,
    mealType: (["breakfast", "lunch", "afternoon_tea", "dinner"] as const)[
      index % 4
    ],
    mode: "live",
    analysis,
    items,
    originalItems: items,
    userId: fixture.uid,
    mutationId: crypto.randomUUID(),
    updatedAt: "2026-09-28T12:00:00.000Z",
  };
}

beforeEach(() => {
  fixture.list.mockReset();
  fixture.save.mockReset();
  fixture.write.mockReset();
  fixture.sync.mockReset();
  fixture.syncedAt = { [fixture.uid]: "2026-09-28T12:00:00.000Z" };
  fixture.list.mockResolvedValue([]);
  fixture.sync.mockResolvedValue({ synced: 0, remaining: 0, conflicts: 0 });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ ok: true })))
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("MealJournal memoization and shared nutrition calculation", () => {
  it("shares calculateMeal results across dayNutrition, dayCalories, and mealCalories", () => {
    const meals = [
      makeLiveRecord(1, "2026-09-28"),
      makeLiveRecord(2, "2026-09-28"),
      makeLiveRecord(3, "2026-09-28"),
    ];
    const calculateSpy = vi.spyOn(NutritionService.prototype, "calculateMeal");

    const nutrition = dayNutrition(meals);
    const calories = dayCalories(meals);
    const perMeal = meals.map((meal) => mealCalories(meal));

    expect(calculateSpy).toHaveBeenCalledTimes(meals.length);
    expect(nutrition.includedCount).toBeGreaterThan(0);
    expect(calories.mealCount).toBe(meals.length);
    expect(calories.range).not.toBeNull();
    expect(perMeal.every((entry) => entry.source === "reference")).toBe(true);
  });

  it("does not rerun calculateMeal or foodAnalysisSchema.safeParse on unrelated MealJournal state updates", async () => {
    const invalidAnalysis = {
      broken: true,
    } as unknown as FoodAnalysis;
    const records: MealRecord[] = [
      makeLiveRecord(1, "2026-09-28"),
      makeLiveRecord(2, "2026-09-27"),
      makeLiveRecord(3, "2026-09-26", invalidAnalysis),
      makeLiveRecord(4, "2026-09-25"),
    ];
    fixture.list.mockResolvedValue(records);

    const calculateSpy = vi.spyOn(NutritionService.prototype, "calculateMeal");
    const safeParseSpy = vi.spyOn(foodAnalysisSchema, "safeParse");

    render(<MealJournal initialProviderMode="live" />);
    await act(async () => {
      fixture.callback?.({ uid: fixture.uid, email: "perf@example.com" });
    });

    // Switch to History tab so all days and OriginalAnalysisDetails render.
    const nav = await screen.findByRole("navigation", { name: "主導覽" });
    fireEvent.click(within(nav).getByRole("button", { name: "歷史" }));

    await waitFor(() => {
      expect(screen.getAllByText("查看原始 AI 辨識")).toHaveLength(3);
      expect(screen.getByText("原始 AI 辨識未保存")).toBeInTheDocument();
    });

    // Each record should have run calculateMeal at most once and safeParse once per analysis object.
    expect(calculateSpy).toHaveBeenCalledTimes(records.length);
    expect(safeParseSpy).toHaveBeenCalledTimes(records.length);

    calculateSpy.mockClear();
    safeParseSpy.mockClear();

    // Unrelated UI state update 1: open and cancel the delete confirmation dialog.
    const deleteButtons = screen.getAllByRole("button", { name: "刪除" });
    fireEvent.click(deleteButtons[0]);
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    });

    expect(calculateSpy).toHaveBeenCalledTimes(0);
    expect(safeParseSpy).toHaveBeenCalledTimes(0);

    // Unrelated UI state update 2: open the New meal editor and type a note while history is held.
    fireEvent.click(within(nav).getByRole("button", { name: "新增" }));
    const noteInput = await screen.findByLabelText(/餐點備註/);
    fireEvent.change(noteInput, { target: { value: "晚餐少飯" } });
    fireEvent.change(noteInput, { target: { value: "晚餐少飯加菜" } });

    expect(calculateSpy).toHaveBeenCalledTimes(0);
    expect(safeParseSpy).toHaveBeenCalledTimes(0);

    // Unrelated UI state update 3: return to History tab — cached calculations and parsed analyses are reused.
    fireEvent.click(within(nav).getByRole("button", { name: "歷史" }));
    await waitFor(() => {
      expect(screen.getAllByText("查看原始 AI 辨識")).toHaveLength(3);
      expect(screen.getByText("原始 AI 辨識未保存")).toBeInTheDocument();
    });

    expect(calculateSpy).toHaveBeenCalledTimes(0);
    expect(safeParseSpy).toHaveBeenCalledTimes(0);
  });
});
