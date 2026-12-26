import type { CalculatedMeal } from "@/lib/nutrition/calculation";
import { LocalNutritionProvider } from "@/lib/nutrition/local-provider";
import { NutritionService, type ResolvableFood } from "@/lib/nutrition/service";

let sharedNutritionService: NutritionService | null = null;
const mealCalculationCache = new WeakMap<
  readonly ResolvableFood[],
  CalculatedMeal
>();

export function getSharedNutritionService(): NutritionService {
  sharedNutritionService ??= new NutritionService(new LocalNutritionProvider());
  return sharedNutritionService;
}

export function calculateMealCached(items: ResolvableFood[]): CalculatedMeal {
  const cached = mealCalculationCache.get(items);
  if (cached) return cached;
  const calculated = getSharedNutritionService().calculateMeal(items);
  mealCalculationCache.set(items, calculated);
  return calculated;
}
