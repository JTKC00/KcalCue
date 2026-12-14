import { z } from "zod";
import {
  effectivePortion,
  type EditableFoodItem,
} from "@/lib/domain/editable-meal";
import { NutritionService } from "@/lib/nutrition/service";
import { LocalNutritionProvider } from "@/lib/nutrition/local-provider";
import {
  classifyMealCoverage,
  displayFoodCalories,
  displayMealCalories,
  hasUnknownConfirmedPortion,
  isValidNutrientRange,
  mealReferenceEligibility,
  mealShowsTotal,
} from "@/lib/nutrition/calculation";
import type { NutrientRange } from "@/lib/nutrition/types";

export const MAX_MANUAL_KCAL = 20_000;
export const calorieCorrectionInputSchema = z.object({
  kcal: z.number().int().min(0).max(MAX_MANUAL_KCAL),
});
const storedCorrectionSchema = calorieCorrectionInputSchema.extend({
  source: z.literal("user"),
});
export type MealCalorieCorrection = z.infer<typeof storedCorrectionSchema>;

function foodBasis(items: readonly EditableFoodItem[]) {
  // Only meal content belongs here. Resolver metadata can change asynchronously.
  return items
    .map((item) => {
      const portion = effectivePortion(item);
      return JSON.stringify([
        item.id,
        item.displayName.trim(),
        item.identityLevel,
        portion?.portionMin ?? item.portionMin,
        portion?.portionMax ?? item.portionMax,
        portion?.unit ?? item.unit,
        item.preparationMethod?.trim() || null,
        (item.visibleIngredients ?? []).map((name) => name.trim()).sort(),
        item.suspectedDuplicateMilk === true,
        item.userMilkTypeChoice ?? null,
        item.otherMilkNotice?.trim() || null,
      ]);
    })
    .sort();
}

export function sameCalorieBasis(
  left: readonly EditableFoodItem[],
  right: readonly EditableFoodItem[]
): boolean {
  const a = foodBasis(left),
    b = foodBasis(right);
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/** Apply a validated command. Omission is legacy intent; null explicitly clears. */
export function resolveCalorieCorrection(
  input: { kcal: number } | null | undefined,
  items: readonly EditableFoodItem[],
  previous?: {
    items: readonly EditableFoodItem[];
    calorieCorrection?: MealCalorieCorrection | null;
  }
): MealCalorieCorrection | null {
  if (input !== undefined)
    return input === null ? null : { kcal: input.kcal, source: "user" };
  return previous && sameCalorieBasis(items, previous.items)
    ? (previous.calorieCorrection ?? null)
    : null;
}

export interface MealCalorieSummary {
  range: NutrientRange | null;
  source: "user" | "reference" | "unknown";
  coverage: "complete" | "partial" | "insufficient" | "none";
  invalidCorrection: boolean;
}

interface CalorieMeal {
  items: EditableFoodItem[];
  mode: "live" | "manual" | "demo";
  calorieCorrection?: unknown;
}

export function mealCalories(meal: CalorieMeal): MealCalorieSummary {
  const unknown: MealCalorieSummary = {
    range: null,
    source: "unknown",
    coverage: "none",
    invalidCorrection: false,
  };
  if (meal.mode === "demo") return unknown;
  if (meal.calorieCorrection !== undefined && meal.calorieCorrection !== null) {
    const parsed = storedCorrectionSchema.safeParse(meal.calorieCorrection);
    if (!parsed.success) return { ...unknown, invalidCorrection: true };
    return {
      range: { min: parsed.data.kcal, max: parsed.data.kcal },
      source: "user",
      coverage: "complete",
      invalidCorrection: false,
    };
  }
  // A known subtotal is not a whole-meal estimate when any person's confirmed
  // serving is unknown, even if reference coverage would otherwise clear the threshold.
  if (hasUnknownConfirmedPortion(meal.items)) {
    return { ...unknown, coverage: "insufficient" };
  }
  const reference = new NutritionService(
    new LocalNutritionProvider()
  ).calculateMeal(meal.items);
  const coverage = mealReferenceEligibility(reference);
  if (!mealShowsTotal(coverage)) {
    return { ...unknown, coverage };
  }
  return {
    range: displayMealCalories(reference),
    source: "reference",
    coverage,
    invalidCorrection: false,
  };
}

export interface DayCalorieSummary {
  range: NutrientRange | null;
  mealCount: number;
  manualCount: number;
  referenceCount: number;
  partialCount: number;
  unknownCount: number;
  invalidCount: number;
  includedItemCount: number;
  referenceItemCount: number;
  uncalculatedItemCount: number;
  totalItemCount: number;
  incompleteMealCount: number;
  isPartial: boolean;
}

export function dayCalories(records: CalorieMeal[]): DayCalorieSummary {
  const meals = records.filter((record) => record.mode !== "demo");
  const service = new NutritionService(new LocalNutritionProvider());
  let range: NutrientRange | null = null;
  let manualCount = 0;
  let referenceCount = 0;
  let partialCount = 0;
  let unknownCount = 0;
  let invalidCount = 0;
  let includedItemCount = 0;
  let referenceItemCount = 0;
  let uncalculatedItemCount = 0;
  let totalItemCount = 0;

  for (const meal of meals) {
    totalItemCount += meal.items.length;

    if (
      meal.calorieCorrection !== undefined &&
      meal.calorieCorrection !== null
    ) {
      const parsed = storedCorrectionSchema.safeParse(meal.calorieCorrection);
      if (!parsed.success) {
        invalidCount += 1;
        unknownCount += 1;
        uncalculatedItemCount += meal.items.length;
        continue;
      }
      range ??= { min: 0, max: 0 };
      range.min += parsed.data.kcal;
      range.max += parsed.data.kcal;
      manualCount += 1;
      includedItemCount += meal.items.length;
      continue;
    }

    const reference = service.calculateMeal(meal.items);
    let mealCalorieIncluded = 0;
    let mealConfirmedCount = 0;
    for (const food of reference.foods) {
      if (food.food.suspectedDuplicateMilk !== true) {
        mealConfirmedCount += 1;
      }
      const itemCalories = displayFoodCalories(food);
      if (isValidNutrientRange(itemCalories)) {
        range ??= { min: 0, max: 0 };
        range.min += itemCalories.min;
        range.max += itemCalories.max;
        includedItemCount += 1;
        referenceItemCount += 1;
        mealCalorieIncluded += 1;
      } else {
        uncalculatedItemCount += 1;
      }
    }

    const hasPendingDuplicate = mealConfirmedCount < reference.foods.length;
    const rawCoverage = hasUnknownConfirmedPortion(meal.items)
      ? "insufficient"
      : classifyMealCoverage(mealCalorieIncluded, mealConfirmedCount);
    const calorieCoverage =
      hasPendingDuplicate && rawCoverage === "complete"
        ? "partial"
        : rawCoverage;
    if (mealShowsTotal(calorieCoverage)) {
      referenceCount += 1;
      if (calorieCoverage === "partial") partialCount += 1;
    } else {
      unknownCount += 1;
    }
  }

  const incompleteMealCount = partialCount + unknownCount;
  const isPartial =
    uncalculatedItemCount > 0 || incompleteMealCount > 0 || invalidCount > 0;
  return {
    range,
    mealCount: meals.length,
    manualCount,
    referenceCount,
    partialCount,
    unknownCount,
    invalidCount,
    includedItemCount,
    referenceItemCount,
    uncalculatedItemCount,
    totalItemCount,
    incompleteMealCount,
    isPartial,
  };
}
