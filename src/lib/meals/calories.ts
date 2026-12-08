import { z } from "zod";
import { effectivePortion, type EditableFoodItem } from "@/lib/domain/editable-meal";
import { NutritionService } from "@/lib/nutrition/service";
import { LocalNutritionProvider } from "@/lib/nutrition/local-provider";
import {
  displayMealCalories,
  hasUnknownConfirmedPortion,
  mealReferenceEligibility,
  mealShowsTotal,
  roundRange,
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
  return items.map((item) => {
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
  }).sort();
}

export function sameCalorieBasis(
  left: readonly EditableFoodItem[],
  right: readonly EditableFoodItem[],
): boolean {
  const a = foodBasis(left), b = foodBasis(right);
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/** Apply a validated command. Omission is legacy intent; null explicitly clears. */
export function resolveCalorieCorrection(
  input: { kcal: number } | null | undefined,
  items: readonly EditableFoodItem[],
  previous?: { items: readonly EditableFoodItem[]; calorieCorrection?: MealCalorieCorrection | null },
): MealCalorieCorrection | null {
  if (input !== undefined) return input === null ? null : { kcal: input.kcal, source: "user" };
  return previous && sameCalorieBasis(items, previous.items)
    ? previous.calorieCorrection ?? null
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
    range: null, source: "unknown", coverage: "none", invalidCorrection: false,
  };
  if (meal.mode === "demo") return unknown;
  if (meal.calorieCorrection !== undefined && meal.calorieCorrection !== null) {
    const parsed = storedCorrectionSchema.safeParse(meal.calorieCorrection);
    if (!parsed.success) return { ...unknown, invalidCorrection: true };
    return {
      range: { min: parsed.data.kcal, max: parsed.data.kcal },
      source: "user", coverage: "complete", invalidCorrection: false,
    };
  }
  // A known subtotal is not a whole-meal estimate when any person's confirmed
  // serving is unknown, even if reference coverage would otherwise clear the threshold.
  if (hasUnknownConfirmedPortion(meal.items)) {
    return { ...unknown, coverage: "insufficient" };
  }
  const reference = new NutritionService(new LocalNutritionProvider()).calculateMeal(meal.items);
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

export function dayCalories(records: CalorieMeal[]) {
  const meals = records.filter((record) => record.mode !== "demo");
  let range: NutrientRange | null = null;
  let manualCount = 0, referenceCount = 0, partialCount = 0, unknownCount = 0, invalidCount = 0;
  for (const meal of meals) {
    const summary = mealCalories(meal);
    if (summary.range) {
      const contributed = summary.source === "reference"
        ? roundRange(summary.range, 5)
        : summary.range;
      range ??= { min: 0, max: 0 };
      range.min += contributed.min;
      range.max += contributed.max;
    }
    if (summary.source === "user") manualCount++;
    if (summary.source === "reference") referenceCount++;
    if (summary.coverage === "partial") partialCount++;
    if (summary.coverage === "none" || summary.coverage === "insufficient") unknownCount++;
    if (summary.invalidCorrection) invalidCount++;
  }
  return { range, mealCount: meals.length, manualCount, referenceCount, partialCount, unknownCount, invalidCount };
}
