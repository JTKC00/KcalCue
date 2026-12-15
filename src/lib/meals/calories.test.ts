import { describe, expect, it } from "vitest";
import {
  createEditableFoodItems,
  type EditableFoodItem,
} from "@/lib/domain/editable-meal";
import { demoFoodAnalysis } from "@/lib/providers/food-vision/demo";
import { LocalNutritionProvider } from "@/lib/nutrition/local-provider";
import {
  calculateFoodNutrition,
  displayFoodCalories,
} from "@/lib/nutrition/calculation";
import type { NutrientRange } from "@/lib/nutrition/types";
import {
  dayNutrition,
  mealInputSchema,
  newDraft,
  type MealRecord,
} from "./types";
import {
  calorieCorrectionInputSchema,
  dayCalories,
  mealCalories,
  resolveCalorieCorrection,
  sameCalorieBasis,
} from "./calories";

function referenceFood(id = "reference") {
  const item = {
    ...createEditableFoodItems(demoFoodAnalysis.foods)[0],
    id,
    portionMin: 100,
    portionMax: 100,
    unit: "g" as const,
  };
  const match = new LocalNutritionProvider().resolve(item);
  if (!match.profile) throw new Error("Expected a known reference fixture");
  return {
    ...item,
    nutritionMatch: {
      ...match,
      includedInTotal: true,
      profile: {
        ...match.profile,
        nutrientsPer100g: {
          ...match.profile.nutrientsPer100g,
          calories: { min: 180, max: 220 },
        },
      },
    },
  };
}
function unknownFood() {
  const known = referenceFood("unknown");
  return {
    ...known,
    displayName: "完全未知",
    normalizedName: "unknown",
    nutritionMatch: {
      ...known.nutritionMatch,
      includedInTotal: false,
      profile: null,
    },
  };
}
function record(items: EditableFoodItem[] = [referenceFood()]): MealRecord {
  return {
    ...newDraft(),
    items,
    userId: "a",
    updatedAt: "2026-09-26T00:00:00.000Z",
    mutationId: crypto.randomUUID(),
  };
}

describe("calorie correction input", () => {
  it.each([0, 650, 20_000])(
    "accepts explicit whole-meal integer %s",
    (kcal) => {
      expect(
        calorieCorrectionInputSchema.parse({ kcal, source: "ai", protein: 50 })
      ).toEqual({ kcal });
    }
  );
  it.each([-1, 20_001, 1.5, NaN, Infinity, "650", "", null, undefined])(
    "rejects invalid value %s without coercion",
    (kcal) => {
      expect(calorieCorrectionInputSchema.safeParse({ kcal }).success).toBe(
        false
      );
    }
  );
  it("preserves omitted legacy intent, explicit clear and draft-only raw input boundaries", () => {
    const input = {
      ...newDraft(),
      items: [referenceFood()],
      mutationId: crypto.randomUUID(),
      calorieInput: "bad-input",
    };
    expect(newDraft().calorieCorrection).toBeNull();
    expect(mealInputSchema.parse(input).calorieCorrection).toBeNull();
    const legacy = { ...input, calorieCorrection: undefined };
    expect(mealInputSchema.parse(legacy).calorieCorrection).toBeUndefined();
    const command = mealInputSchema.parse({
      ...input,
      calorieCorrection: { kcal: 0, source: "ai" },
    });
    expect(command.calorieCorrection).toEqual({ kcal: 0 });
    expect(command).not.toHaveProperty("calorieInput");
  });
});

describe("meal content basis and correction commands", () => {
  it("ignores order, resolver completion and confidence but preserves stable IDs", () => {
    const foods = [referenceFood("a"), referenceFood("b")];
    const next = foods
      .map((item) => ({
        ...item,
        normalizedName: "async resolver normalization",
        nutritionMatch: null,
        recognitionConfidence: 0.1,
        portionConfidence: 0.2,
        uncertaintyReasons: ["new warning"],
        originalPortionMin: 1,
        originalPortionMax: 2,
      }))
      .reverse();
    expect(sameCalorieBasis(foods, next)).toBe(true);
    expect(sameCalorieBasis(foods, [foods[0], foods[0]])).toBe(false);
  });
  it.each([
    { id: "new-id" },
    { displayName: "另一種食物" },
    { identityLevel: "dish" as const },
    { portionMin: 99 },
    { portionMax: 101 },
    { unit: "ml" as const },
    { preparationMethod: "fried" },
    { visibleIngredients: ["extra sauce"] },
    { suspectedDuplicateMilk: true as const },
    { userMilkTypeChoice: "oat" as const },
    { otherMilkNotice: "請選擇奶類" },
  ])("detects changed content %j", (change) => {
    const food = referenceFood();
    expect(sameCalorieBasis([food], [{ ...food, ...change }])).toBe(false);
  });
  it("detects milk confirmation flag changes and clears stale manual overrides", () => {
    const base = referenceFood();
    const duplicate = { ...base, suspectedDuplicateMilk: true as const };
    const oat = { ...base, userMilkTypeChoice: "oat" as const };
    const whole = { ...base, userMilkTypeChoice: "whole" as const };
    const otherNotice = { ...base, otherMilkNotice: "  請選擇奶類  " };
    const blankNotice = { ...base, otherMilkNotice: "   " };

    expect(sameCalorieBasis([duplicate], [base])).toBe(false);
    expect(sameCalorieBasis([oat], [whole])).toBe(false);
    expect(sameCalorieBasis([otherNotice], [base])).toBe(false);
    expect(sameCalorieBasis([blankNotice], [base])).toBe(true);
    expect(
      resolveCalorieCorrection(undefined, [base], {
        items: [duplicate],
        calorieCorrection: { kcal: 500, source: "user" },
      })
    ).toBeNull();
  });
  it("distinguishes set, clear and omitted commands without changing prior values", () => {
    const previous = {
      items: [referenceFood()],
      calorieCorrection: { kcal: 650, source: "user" as const },
    };
    expect(
      resolveCalorieCorrection(undefined, previous.items, previous)
    ).toEqual(previous.calorieCorrection);
    expect(resolveCalorieCorrection(null, previous.items, previous)).toBeNull();
    expect(
      resolveCalorieCorrection({ kcal: 0 }, previous.items, previous)
    ).toEqual({ kcal: 0, source: "user" });
    expect(resolveCalorieCorrection(undefined, [], previous)).toBeNull();
    expect(resolveCalorieCorrection(undefined, previous.items)).toBeNull();
    expect(previous.calorieCorrection.kcal).toBe(650);
  });
});

describe("final calories without fabricated macros", () => {
  it("persists an unknown personal serving without counting a known subtotal as the whole meal while counting known items in daily known totals", () => {
    const unresolved = {
      ...referenceFood("shared-buffet"),
      portionMin: null,
      portionMax: null,
      originalPortionMin: null,
      originalPortionMax: null,
      nutritionMatch: null,
    };
    const meal = record([
      referenceFood("rice"),
      referenceFood("chicken"),
      referenceFood("veg"),
      unresolved,
    ]);
    const accepted = mealInputSchema.safeParse({
      ...meal,
      mutationId: crypto.randomUUID(),
    });
    expect(accepted.success).toBe(true);
    expect(mealCalories(meal)).toMatchObject({
      range: null,
      source: "unknown",
      coverage: "insufficient",
    });
    expect(dayCalories([meal])).toMatchObject({
      range: { min: 540, max: 660 },
      unknownCount: 1,
      incompleteMealCount: 1,
      includedItemCount: 3,
      uncalculatedItemCount: 1,
      isPartial: true,
    });
    expect(
      mealCalories({
        ...meal,
        calorieCorrection: { kcal: 650, source: "user" },
      })
    ).toMatchObject({
      range: { min: 650, max: 650 },
      source: "user",
    });
    expect(
      mealInputSchema.safeParse({
        ...meal,
        mutationId: crypto.randomUUID(),
        items: [{ ...unresolved, portionMax: 100 }],
      }).success
    ).toBe(false);
  });
  it("distinguishes complete reference, known partial calories and wholly unknown food", () => {
    const known = record();
    expect(mealCalories(known)).toMatchObject({
      range: { min: 180, max: 220 },
      source: "reference",
      coverage: "complete",
    });
    expect(
      mealCalories({ ...known, items: [...known.items, unknownFood()] })
    ).toMatchObject({ range: null, coverage: "insufficient" });
    expect(
      mealCalories({
        ...known,
        items: [
          referenceFood("a"),
          referenceFood("b"),
          referenceFood("c"),
          unknownFood(),
        ],
      })
    ).toMatchObject({
      range: { min: 540, max: 660 },
      coverage: "partial",
    });
    expect(mealCalories({ ...known, items: [unknownFood()] })).toMatchObject({
      range: null,
      source: "unknown",
      coverage: "none",
    });
  });
  it("keeps insufficient meals unknown per meal while including their known items in daily partial totals", () => {
    const incomplete = record([referenceFood(), unknownFood()]);
    const complete = record();
    expect(mealCalories(incomplete)).toMatchObject({
      range: null,
      source: "unknown",
      coverage: "insufficient",
    });
    expect(dayCalories([incomplete])).toMatchObject({
      range: { min: 180, max: 220 },
      mealCount: 1,
      referenceCount: 0,
      unknownCount: 1,
      incompleteMealCount: 1,
      includedItemCount: 1,
      referenceItemCount: 1,
      uncalculatedItemCount: 1,
      totalItemCount: 2,
      isPartial: true,
    });
    expect(dayCalories([complete, incomplete])).toMatchObject({
      range: { min: 360, max: 440 },
      mealCount: 2,
      referenceCount: 1,
      unknownCount: 1,
      incompleteMealCount: 1,
      includedItemCount: 2,
      referenceItemCount: 2,
      uncalculatedItemCount: 1,
      totalItemCount: 3,
      isPartial: true,
    });
    expect(
      mealCalories({
        ...incomplete,
        calorieCorrection: { kcal: 650, source: "user" },
      })
    ).toMatchObject({
      range: { min: 650, max: 650 },
      coverage: "complete",
      source: "user",
    });
  });
  it("uses an exact user-entered integer without rounding, reference double-counting or macro changes", () => {
    const before = record();
    const after = {
      ...before,
      calorieCorrection: { kcal: 723, source: "user" as const },
    };
    const original = structuredClone(before);
    expect(mealCalories(after)).toMatchObject({
      range: { min: 723, max: 723 },
      source: "user",
    });
    expect(dayCalories([after]).range).toEqual({ min: 723, max: 723 });
    expect(dayNutrition([after])).toEqual(dayNutrition([before]));
    expect(before).toEqual(original);
  });
  it("allows user zero and valid zero-kcal reference food while keeping macros independent", () => {
    const meal = {
      ...record(),
      items: [unknownFood()],
      calorieCorrection: { kcal: 0, source: "user" as const },
    };
    expect(mealCalories(meal)).toMatchObject({
      range: { min: 0, max: 0 },
      coverage: "complete",
    });
    expect(dayCalories([meal])).toMatchObject({
      range: { min: 0, max: 0 },
      manualCount: 1,
      unknownCount: 0,
      uncalculatedItemCount: 0,
      isPartial: false,
    });
    expect(dayNutrition([meal]).coverage).toBe("none");
    expect(dayNutrition([meal]).macroIncludedCount).toEqual({
      protein: 0,
      carbs: 0,
      fat: 0,
    });
    expect(mealCalories({ ...meal, calorieCorrection: null }).range).toBeNull();

    const zeroRef = referenceFood("zero-tea");
    const zeroProfile = {
      ...zeroRef.nutritionMatch!.profile!,
      nutrientsPer100g: {
        calories: { min: 0, max: 0 },
        protein: { min: 0, max: 0 },
        carbs: { min: 0, max: 0 },
        fat: { min: 0, max: 0 },
      },
    };
    const zeroMeal = record([
      {
        ...zeroRef,
        nutritionMatch: { ...zeroRef.nutritionMatch!, profile: zeroProfile },
      },
    ]);
    expect(dayCalories([zeroMeal])).toMatchObject({
      range: { min: 0, max: 0 },
      includedItemCount: 1,
      uncalculatedItemCount: 0,
      isPartial: false,
    });
    expect(dayNutrition([zeroMeal]).macroIncludedCount).toEqual({
      protein: 1,
      carbs: 1,
      fat: 1,
    });
  });
  it("sums mixed sources once, excludes demo meals and reports incomplete meals separately", () => {
    const known = record();
    const manual = {
      ...known,
      calorieCorrection: { kcal: 600, source: "user" as const },
    };
    const unknown = { ...known, items: [unknownFood()] };
    const demo = { ...manual, mode: "demo" as const };
    expect(dayCalories([known, manual, unknown, demo])).toEqual({
      range: { min: 780, max: 820 },
      mealCount: 3,
      manualCount: 1,
      referenceCount: 1,
      partialCount: 0,
      unknownCount: 1,
      invalidCount: 0,
      includedItemCount: 2,
      referenceItemCount: 1,
      uncalculatedItemCount: 1,
      totalItemCount: 3,
      incompleteMealCount: 1,
      isPartial: true,
    });
    const manualWithMixedItems = {
      ...record([referenceFood("a"), unknownFood()]),
      calorieCorrection: { kcal: 500, source: "user" as const },
    };
    const incompleteWithKnownItem = record([referenceFood("b"), unknownFood()]);
    expect(
      dayCalories([manualWithMixedItems, incompleteWithKnownItem])
    ).toMatchObject({
      range: { min: 680, max: 720 },
      manualCount: 1,
      unknownCount: 1,
      incompleteMealCount: 1,
      includedItemCount: 3,
      referenceItemCount: 1,
      uncalculatedItemCount: 1,
      isPartial: true,
    });
    expect(
      dayNutrition([manualWithMixedItems, incompleteWithKnownItem])
    ).toMatchObject({
      includedCount: 2,
      uncalculatedCount: 2,
      totalCount: 4,
      macroIncludedCount: { protein: 2, carbs: 2, fat: 2 },
    });
    expect(
      dayCalories([
        {
          ...known,
          items: [
            referenceFood("a"),
            referenceFood("b"),
            referenceFood("c"),
            unknownFood(),
          ],
        },
      ]).partialCount
    ).toBe(1);
    expect(dayCalories([unknown, demo]).range).toBeNull();
    expect(dayCalories([]).range).toBeNull();
  });
  it("tracks partial per-macro nutrient data independently without dropping valid macros", () => {
    const base = referenceFood("partial-macro");
    const partialProfile = {
      ...base.nutritionMatch!.profile!,
      nutrientsPer100g: {
        calories: { min: 100, max: 120 },
        protein: { min: 10, max: 12 },
        carbs: { min: Number.NaN, max: Number.NaN },
        fat: { min: 4, max: 5 },
      },
    };
    const meal = record([
      {
        ...base,
        nutritionMatch: { ...base.nutritionMatch!, profile: partialProfile },
      },
    ]);
    const stats = dayNutrition([meal]);
    expect(stats.macroIncludedCount).toEqual({ protein: 1, carbs: 0, fat: 1 });
    expect(stats.totals.protein).toEqual({ min: 10, max: 12 });
    expect(stats.totals.fat).toEqual({ min: 4, max: 5 });
  });
  it("validates raw nutrient ranges before rounding, survives missing nutrient fields, and rejects corrupted data without zero-filling", () => {
    const base = referenceFood("inverted-cal");
    const invertedProfile = {
      ...base.nutritionMatch!.profile!,
      nutrientsPer100g: {
        calories: { min: 103, max: 102 },
        protein: { min: 10, max: 12 },
        carbs: { min: 20, max: 25 },
        fat: { min: 4, max: 5 },
      },
    };
    const invertedItem = {
      ...base,
      nutritionMatch: { ...base.nutritionMatch!, profile: invertedProfile },
    };
    const invertedCalc = calculateFoodNutrition(
      invertedItem,
      invertedItem.nutritionMatch
    );
    // Raw min=103 > max=102 must NOT be rounded into a bogus 100–105 range.
    expect(displayFoodCalories(invertedCalc)).toBeNull();
    expect(invertedCalc.includedInTotal).toBe(false);
    expect(dayCalories([record([invertedItem])])).toMatchObject({
      range: null,
      unknownCount: 1,
      uncalculatedItemCount: 1,
    });
    // Valid macros on the same profile are preserved instead of thrown away or zero-filled.
    expect(dayNutrition([record([invertedItem])])).toMatchObject({
      macroIncludedCount: { protein: 1, carbs: 1, fat: 1 },
      completeMacroItemCount: 1,
      totals: {
        protein: { min: 10, max: 12 },
        carbs: { min: 20, max: 25 },
        fat: { min: 4, max: 5 },
      },
    });

    // Missing entire carbs field (undefined), negative protein, and Infinity fat must never throw TypeError.
    const corruptedItem = {
      ...base,
      id: "corrupted",
      nutritionMatch: {
        ...base.nutritionMatch!,
        profile: {
          ...base.nutritionMatch!.profile!,
          nutrientsPer100g: {
            calories: { min: 150, max: 180 },
            protein: { min: -2, max: 5 },
            carbs: undefined as unknown as NutrientRange,
            fat: { min: 3, max: Number.POSITIVE_INFINITY },
          },
        },
      },
    };
    const zeroValidItem = {
      ...base,
      id: "zero-valid",
      nutritionMatch: {
        ...base.nutritionMatch!,
        profile: {
          ...base.nutritionMatch!.profile!,
          nutrientsPer100g: {
            calories: { min: 0, max: 0 },
            protein: { min: 0, max: 0 },
            carbs: { min: 0, max: 0 },
            fat: { min: 0, max: 0 },
          },
        },
      },
    };
    const mixedMeal = record([corruptedItem, zeroValidItem]);
    // Both items have valid calories -> daily calories are COMPLETE (not marked partial for missing carbs!).
    expect(dayCalories([mixedMeal])).toMatchObject({
      range: { min: 150, max: 180 },
      isPartial: false,
      uncalculatedItemCount: 0,
    });
    // Only zeroValidItem has valid macros (valid 0g is preserved; corrupted macros are NOT zero-filled).
    expect(dayNutrition([mixedMeal])).toMatchObject({
      macroIncludedCount: { protein: 1, carbs: 1, fat: 1 },
      macroUncalculatedCount: { protein: 1, carbs: 1, fat: 1 },
      completeMacroItemCount: 1,
      totals: {
        protein: { min: 0, max: 0 },
        carbs: { min: 0, max: 0 },
        fat: { min: 0, max: 0 },
      },
    });
  });
  it("tracks disjoint per-macro coverage without faking a shared complete item count and keeps calorie completeness independent", () => {
    const baseA = referenceFood("only-pf");
    const itemA = {
      ...baseA,
      nutritionMatch: {
        ...baseA.nutritionMatch!,
        profile: {
          ...baseA.nutritionMatch!.profile!,
          nutrientsPer100g: {
            calories: { min: 120, max: 140 },
            protein: { min: 15, max: 18 },
            carbs: undefined as unknown as NutrientRange,
            fat: { min: 5, max: 6 },
          },
        },
      },
    };
    const baseB = referenceFood("only-c");
    const itemB = {
      ...baseB,
      nutritionMatch: {
        ...baseB.nutritionMatch!,
        profile: {
          ...baseB.nutritionMatch!.profile!,
          nutrientsPer100g: {
            calories: { min: 80, max: 100 },
            protein: { min: Number.NaN, max: Number.NaN },
            carbs: { min: 20, max: 24 },
            fat: { min: -1, max: 2 },
          },
        },
      },
    };
    const meal = record([itemA, itemB]);
    expect(dayCalories([meal])).toMatchObject({
      range: { min: 200, max: 240 },
      isPartial: false,
      uncalculatedItemCount: 0,
    });
    expect(dayNutrition([meal])).toMatchObject({
      totalCount: 2,
      macroIncludedCount: { protein: 1, carbs: 1, fat: 1 },
      macroUncalculatedCount: { protein: 1, carbs: 1, fat: 1 },
      completeMacroItemCount: 0,
      totals: {
        protein: { min: 15, max: 18 },
        carbs: { min: 20, max: 24 },
        fat: { min: 5, max: 6 },
      },
    });
    // Manual whole-meal override counts calories once and does not fabricate missing macros.
    const manualOverrideMeal: MealRecord = {
      ...meal,
      calorieCorrection: { kcal: 300, source: "user" },
    };
    expect(dayCalories([manualOverrideMeal])).toMatchObject({
      range: { min: 300, max: 300 },
      isPartial: false,
      manualCount: 1,
    });
    expect(dayNutrition([manualOverrideMeal]).completeMacroItemCount).toBe(0);
  });
  it.each([
    { kcal: NaN, source: "user" },
    { kcal: 650, source: "ai" },
    { kcal: "650", source: "user" },
    {},
    0,
  ])(
    "fails closed for malformed persisted correction %j",
    (calorieCorrection) => {
      const meal = { ...record(), calorieCorrection };
      expect(mealCalories(meal)).toEqual({
        range: null,
        source: "unknown",
        coverage: "none",
        invalidCorrection: true,
      });
      expect(dayCalories([meal])).toMatchObject({
        range: null,
        unknownCount: 1,
        invalidCount: 1,
      });
    }
  );
});
