import type { ObservedFood } from "@/lib/domain/food-analysis";
import {
  effectivePortion,
  type PortionAnchor,
} from "@/lib/domain/editable-meal";
import { SUSPECTED_DUPLICATE_MILK_NOTICE } from "@/lib/domain/milk-dedupe";
import type {
  MealCoverage,
  NutrientRange,
  NutrientRangePer100g,
  NutrientRangeSet,
  NutritionMatch,
  NutritionProfile,
} from "./types";
import { MEAL_TOTAL_COVERAGE_THRESHOLD } from "./types";

export type { NutrientRange, MealCoverage };

export interface NutritionRanges {
  calories: NutrientRange;
  protein: NutrientRange;
  carbs: NutrientRange;
  fat: NutrientRange;
}

export interface CalculatedFood {
  food: ObservedFood;
  profile: NutritionProfile | null;
  match: NutritionMatch | null;
  ranges: NutritionRanges | null;
  includedInTotal: boolean;
  unavailableReason?: string;
}

export interface CalculatedMeal {
  foods: CalculatedFood[];
  totals: NutritionRanges;
  midpointCalories: number;
  coverage: MealCoverage;
  includedCount: number;
  totalCount: number;
}

const emptyRanges = (): NutritionRanges => ({
  calories: { min: 0, max: 0 },
  protein: { min: 0, max: 0 },
  carbs: { min: 0, max: 0 },
  fat: { min: 0, max: 0 },
});

export function isValidNutrientRange(
  range: NutrientRange | null | undefined
): range is NutrientRange {
  return Boolean(
    range &&
    typeof range.min === "number" &&
    typeof range.max === "number" &&
    Number.isFinite(range.min) &&
    Number.isFinite(range.max) &&
    range.min >= 0 &&
    range.max >= range.min
  );
}

export function portionRangeToGrams(
  food: Pick<ObservedFood, "portionMin" | "portionMax" | "unit">,
  profile: NutritionProfile
): NutrientRange | null {
  const gramsPerUnit = profile.gramsPerUnit[food.unit];
  if (food.portionMin === null || food.portionMax === null) return null;
  if (
    !Number.isFinite(food.portionMin) ||
    !Number.isFinite(food.portionMax) ||
    food.portionMin < 0 ||
    food.portionMax < food.portionMin
  ) {
    return null;
  }
  if (!gramsPerUnit || !Number.isFinite(gramsPerUnit) || gramsPerUnit <= 0)
    return null;

  return {
    min: food.portionMin * gramsPerUnit,
    max: food.portionMax * gramsPerUnit,
  };
}

function scaleNutrientRanges(
  nutrients: Partial<NutrientRangeSet> | null | undefined,
  factor: NutrientRange,
  divisor = 1
): NutritionRanges {
  const invalid: NutrientRange = { min: Number.NaN, max: Number.NaN };
  const validScale =
    isValidNutrientRange(factor) && Number.isFinite(divisor) && divisor > 0;
  const scale = (range: NutrientRange | null | undefined): NutrientRange => {
    if (!validScale || !isValidNutrientRange(range)) {
      return { ...invalid };
    }
    return {
      min: (range.min * factor.min) / divisor,
      max: (range.max * factor.max) / divisor,
    };
  };
  return {
    calories: scale(nutrients?.calories),
    protein: scale(nutrients?.protein),
    carbs: scale(nutrients?.carbs),
    fat: scale(nutrients?.fat),
  };
}

export function calculateNutritionRanges(
  nutrients: NutrientRangePer100g,
  grams: NutrientRange
): NutritionRanges {
  return scaleNutrientRanges(nutrients, grams, 100);
}

export function calculateServingRanges(
  nutrients: NutrientRangeSet,
  portion: NutrientRange
): NutritionRanges {
  return scaleNutrientRanges(nutrients, portion);
}

export function classifyMealCoverage(
  includedCount: number,
  totalCount: number
): MealCoverage {
  if (totalCount === 0 || includedCount === 0) return "none";
  if (includedCount === totalCount) return "complete";
  if (includedCount / totalCount >= MEAL_TOTAL_COVERAGE_THRESHOLD)
    return "partial";
  return "insufficient";
}

export function mealShowsTotal(coverage: MealCoverage): boolean {
  return coverage === "complete" || coverage === "partial";
}

export function hasUnknownConfirmedPortion(
  items: readonly Pick<
    ObservedFood,
    "portionMin" | "portionMax" | "suspectedDuplicateMilk"
  >[]
): boolean {
  return items.some(
    (item) =>
      item.suspectedDuplicateMilk !== true &&
      (item.portionMin === null || item.portionMax === null)
  );
}

/** Shared reference-nutrition eligibility used by meal totals, day totals, and ResultView. */
export function mealReferenceEligibility(
  calculated: CalculatedMeal
): MealCoverage {
  if (hasUnknownConfirmedPortion(calculated.foods.map((entry) => entry.food))) {
    return "insufficient";
  }
  if (
    calculated.includedCount === 0 ||
    !isValidNutrientRange(calculated.totals.calories)
  ) {
    return "none";
  }
  if (!mealShowsTotal(calculated.coverage)) return "insufficient";
  return calculated.includedCount === calculated.totalCount
    ? "complete"
    : "partial";
}

export type CalculableFood = ObservedFood & {
  portionAnchor?: PortionAnchor | null;
};

export function calculateFoodNutrition(
  food: CalculableFood,
  match: NutritionMatch | null
): CalculatedFood {
  if (food.suspectedDuplicateMilk === true) {
    return {
      food,
      profile: null,
      match,
      ranges: null,
      includedInTotal: false,
      unavailableReason: SUSPECTED_DUPLICATE_MILK_NOTICE,
    };
  }
  if (food.portionMin === null || food.portionMax === null) {
    return {
      food,
      profile: null,
      match: null,
      ranges: null,
      includedInTotal: false,
      unavailableReason:
        "這項食物的個人食用份量未知；填入份量後才可估算 kcal。",
    };
  }
  const profile = match?.profile ?? null;
  if (!profile || !match?.includedInTotal) {
    return {
      food,
      profile,
      match,
      ranges: null,
      includedInTotal: false,
      unavailableReason:
        match?.reasons[0] ?? "未有足夠可靠的營養參考資料，暫不計入總數。",
    };
  }

  const anchor = effectivePortion(food);
  const useAnchor = Boolean(
    anchor &&
    (profile.nutrientsPerUnit?.[anchor.unit] ||
      profile.gramsPerUnit[anchor.unit])
  );
  const calcUnit = useAnchor && anchor ? anchor.unit : food.unit;
  const calcMin = useAnchor && anchor ? anchor.portionMin : food.portionMin;
  const calcMax = useAnchor && anchor ? anchor.portionMax : food.portionMax;

  const perUnit = profile.nutrientsPerUnit?.[calcUnit];
  if (perUnit) {
    const ranges = calculateServingRanges(perUnit, {
      min: calcMin,
      max: calcMax,
    });
    const hasValidCalories = isValidNutrientRange(ranges.calories);
    const hasAnyValidNutrient =
      hasValidCalories ||
      isValidNutrientRange(ranges.protein) ||
      isValidNutrientRange(ranges.carbs) ||
      isValidNutrientRange(ranges.fat);
    return {
      food,
      profile,
      match,
      ranges: hasAnyValidNutrient ? ranges : null,
      includedInTotal: hasValidCalories,
      ...(hasValidCalories
        ? {}
        : { unavailableReason: "營養參考數值無效，暫不計入總數。" }),
    };
  }

  const grams = portionRangeToGrams(
    { unit: calcUnit, portionMin: calcMin, portionMax: calcMax },
    profile
  );
  if (!grams) {
    return {
      food,
      profile,
      match,
      ranges: null,
      includedInTotal: false,
      unavailableReason: "這項食物未有相應單位換算，暫不計入總數。",
    };
  }

  const ranges = calculateNutritionRanges(profile.nutrientsPer100g, grams);
  const hasValidCalories = isValidNutrientRange(ranges.calories);
  const hasAnyValidNutrient =
    hasValidCalories ||
    isValidNutrientRange(ranges.protein) ||
    isValidNutrientRange(ranges.carbs) ||
    isValidNutrientRange(ranges.fat);
  return {
    food,
    profile,
    match,
    ranges: hasAnyValidNutrient ? ranges : null,
    includedInTotal: hasValidCalories,
    ...(hasValidCalories
      ? {}
      : { unavailableReason: "營養參考數值無效，暫不計入總數。" }),
  };
}

function addRange(target: NutrientRange, next: NutrientRange): void {
  target.min += next.min;
  target.max += next.max;
}

export function calculateMealNutrition(
  foods: CalculatedFood[]
): CalculatedMeal {
  const totals = emptyRanges();
  let includedCount = 0;

  // Pending duplicate rows never contribute calories, but they must remain
  // visible in the meal's coverage denominator. A matched confirmed serving
  // cannot make a meal with unresolved duplicate rows look complete.
  let confirmedCount = 0;
  for (const food of foods) {
    if (food.food.suspectedDuplicateMilk === true) continue;
    confirmedCount += 1;
    if (!food.ranges || !food.includedInTotal) continue;
    if (isValidNutrientRange(food.ranges.calories)) {
      includedCount += 1;
      addRange(totals.calories, food.ranges.calories);
    }
    if (isValidNutrientRange(food.ranges.protein)) {
      addRange(totals.protein, food.ranges.protein);
    }
    if (isValidNutrientRange(food.ranges.carbs)) {
      addRange(totals.carbs, food.ranges.carbs);
    }
    if (isValidNutrientRange(food.ranges.fat)) {
      addRange(totals.fat, food.ranges.fat);
    }
  }

  const confirmedCoverage = classifyMealCoverage(includedCount, confirmedCount);
  const hasPendingDuplicate = confirmedCount < foods.length;
  return {
    foods,
    totals,
    midpointCalories: (totals.calories.min + totals.calories.max) / 2,
    // Keep the reliable confirmed subtotal visible, but never call it a
    // complete meal when an unresolved extra serving could change that total.
    coverage:
      hasPendingDuplicate && confirmedCoverage === "complete"
        ? "partial"
        : confirmedCoverage,
    includedCount,
    totalCount: foods.length,
  };
}

export const DISPLAY_CALORIE_INCREMENT = 5;

export function roundRange(range: NutrientRange, increment = 1): NutrientRange {
  const eps = 1e-9;
  const min = Math.floor(range.min / increment + eps) * increment;
  const max =
    range.max <= 0 ? 0 : Math.ceil(range.max / increment - eps) * increment;
  return {
    min: Object.is(min, -0) ? 0 : min,
    max: Object.is(max, -0) ? 0 : max,
  };
}

/** Display-rounded 5 kcal range for a single calculated food item. Validates raw bounds before rounding. */
export function displayFoodCalories(
  food: Pick<CalculatedFood, "includedInTotal" | "ranges">,
  increment = DISPLAY_CALORIE_INCREMENT
): NutrientRange | null {
  if (!food.includedInTotal || !food.ranges) return null;
  if (!isValidNutrientRange(food.ranges.calories)) return null;
  return roundRange(food.ranges.calories, increment);
}

/**
 * Display-rounded 5 kcal range for a whole meal, summed from each included
 * food's display range so food rows, meal totals, and day totals always align
 * without writing display rounding back into raw `CalculatedMeal.totals`.
 */
export function displayMealCalories(
  meal: Pick<CalculatedMeal, "foods">,
  increment = DISPLAY_CALORIE_INCREMENT
): NutrientRange {
  const total: NutrientRange = { min: 0, max: 0 };
  for (const food of meal.foods) {
    const calories = displayFoodCalories(food, increment);
    if (!calories) continue;
    total.min += calories.min;
    total.max += calories.max;
  }
  return total;
}
