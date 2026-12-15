import type { FoodAnalysis, ObservedFood } from "./food-analysis";
import {
  createEditableFoodItems,
  type EditableFoodItem,
} from "./editable-meal";

const DEFAULT_PHOTO_UNCERTAINTY = "相片無法提供食物的實際重量及完整烹調資料。";

export type ConfidenceLevel = "high" | "medium" | "low";

export function confidenceLevel(score: number): ConfidenceLevel {
  if (score >= 0.8) return "high";
  if (score >= 0.55) return "medium";
  return "low";
}

export function foodConfidence(food: ObservedFood): ConfidenceLevel {
  return confidenceLevel(
    Math.min(food.recognitionConfidence, food.portionConfidence)
  );
}

export function mealConfidence(foods: ObservedFood[]): ConfidenceLevel {
  if (foods.length === 0) return "low";
  const conservativeScore = Math.min(
    ...foods.map((food) =>
      Math.min(food.recognitionConfidence, food.portionConfidence)
    )
  );
  return confidenceLevel(conservativeScore);
}

export function recognitionConfidenceLevel(
  foods: ObservedFood[]
): ConfidenceLevel {
  if (foods.length === 0) return "low";
  return confidenceLevel(
    Math.min(...foods.map((food) => food.recognitionConfidence))
  );
}

export function portionConfidenceLevel(foods: ObservedFood[]): ConfidenceLevel {
  if (foods.length === 0) return "low";
  return confidenceLevel(
    Math.min(...foods.map((food) => food.portionConfidence))
  );
}

function deduplicateReasons(reasons: readonly string[]): string[] {
  const seen = new Set<string>();

  return reasons.filter((reason) => {
    const key = reason.trim().toLocaleLowerCase("zh-HK");
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function collectUncertaintyReasons(analysis: FoodAnalysis): string[] {
  const unique = deduplicateReasons([
    ...analysis.uncertaintyReasons,
    ...analysis.unknownInformation,
    ...analysis.foods.flatMap((food) => food.uncertaintyReasons),
  ]);

  return unique.length > 0 ? unique : [DEFAULT_PHOTO_UNCERTAINTY];
}

export function collectActiveUncertaintyReasons(
  analysis: FoodAnalysis,
  activeItems: readonly EditableFoodItem[]
): string[] {
  const originalIds = createEditableFoodItems(analysis.foods).map(
    (food) => food.id
  );
  const activeIdSet = new Set(activeItems.map((item) => item.id));
  const hasDeletedOriginalFood = originalIds.some((id) => !activeIdSet.has(id));

  if (!hasDeletedOriginalFood) {
    return collectUncertaintyReasons({ ...analysis, foods: [...activeItems] });
  }

  // Once any originally detected AI food is deleted, the meal-level unstructured
  // analysis.uncertaintyReasons and analysis.unknownInformation arrays can still
  // reference the deleted food. Keep surviving items' structured per-food reasons
  // plus the truthful whole-meal baseline without relying on fragile substring matching.
  const hasRemainingOriginalFood = originalIds.some((id) =>
    activeIdSet.has(id)
  );
  const unique = deduplicateReasons([
    ...activeItems.flatMap((food) => food.uncertaintyReasons),
    ...(hasRemainingOriginalFood ? [DEFAULT_PHOTO_UNCERTAINTY] : []),
  ]);

  return unique.length > 0 ? unique : [DEFAULT_PHOTO_UNCERTAINTY];
}
