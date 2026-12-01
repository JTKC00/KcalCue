import type { FoodAnalysis, FoodEstimate, ObservedFood, PortionUnit } from "./food-analysis";
import type { NutritionMatch, NutritionProfile } from "@/lib/nutrition/types";
import { normalizeFoodName } from "@/lib/nutrition/canonical";
import { LocalNutritionProvider } from "@/lib/nutrition/local-provider";
import { isMilkTypeUncertainty, photoMilkChoiceByLabel, type UserMilkTypeChoice } from "@/lib/nutrition/photo-milk";
import { PHOTO_MILK_OTHER_REASON } from "@/lib/nutrition/negative-rules";

export type PortionPreset = "small" | "regular" | "large";

export interface PortionAnchor {
  /** Semantic unit that established the portion bounds (used for calculation and presets). */
  unit: PortionUnit;
  /** Exact unrounded effective portion bounds in `unit`. */
  portionMin: number;
  portionMax: number;
  /** Exact unrounded original baseline bounds in `unit` for preset scaling. */
  originalPortionMin: number;
  originalPortionMax: number;
  /** Ratio `gramsPerUnit[anchor.unit] / gramsPerUnit[displayUnit]` for projecting presets into `food.unit`. */
  unitScale?: number;
}

export interface EffectivePortion {
  unit: PortionUnit;
  portionMin: number;
  portionMax: number;
}

export interface EditableFoodItem extends ObservedFood {
  id: string;
  originalPortionMin: number | null;
  originalPortionMax: number | null;
  /**
   * Unrounded calculation/preset anchor kept across compatible unit switches
   * and rounded display presets so unit toggles never drift or shift baselines.
   */
  portionAnchor?: PortionAnchor;
  nutritionMatch?: NutritionMatch | null;
  /**
   * Photo items come from a vision analysis. Manual items are typed.
   * Absent on meals saved before the photo milk confirmation.
   */
  entrySource?: "photo" | "manual";
  /**
   * Set only by the milk chooser. Saved with the meal so a later edit
   * still treats the row as that choice. A model name is not this flag.
   */
  userMilkTypeChoice?: UserMilkTypeChoice;
}

export function isValidPortionAnchor(
  anchor: PortionAnchor | null | undefined,
): anchor is PortionAnchor {
  return Boolean(
    anchor &&
    Number.isFinite(anchor.portionMin) &&
    Number.isFinite(anchor.portionMax) &&
    anchor.portionMin > 0 &&
    anchor.portionMax >= anchor.portionMin &&
    Number.isFinite(anchor.originalPortionMin) &&
    Number.isFinite(anchor.originalPortionMax) &&
    anchor.originalPortionMin > 0 &&
    anchor.originalPortionMax >= anchor.originalPortionMin,
  );
}

export function effectivePortion(
  food: Pick<ObservedFood, "unit" | "portionMin" | "portionMax"> & {
    portionAnchor?: PortionAnchor | null;
  },
): EffectivePortion | null {
  if (food.portionMin === null || food.portionMax === null) return null;
  if (isValidPortionAnchor(food.portionAnchor)) {
    return {
      unit: food.portionAnchor.unit,
      portionMin: food.portionAnchor.portionMin,
      portionMax: food.portionAnchor.portionMax,
    };
  }
  return {
    unit: food.unit,
    portionMin: food.portionMin,
    portionMax: food.portionMax,
  };
}

export function hasKnownPortion<T extends ObservedFood>(food: T): food is T & FoodEstimate {
  return food.portionMin !== null && food.portionMax !== null;
}

function stripPortionAnchor(food: EditableFoodItem): EditableFoodItem {
  if (!("portionAnchor" in food)) return food;
  const next = { ...food };
  delete next.portionAnchor;
  return next;
}

export function renameFoodItem(
  food: EditableFoodItem,
  name: string,
  originalFood: ObservedFood = food,
): EditableFoodItem {
  const milkChoice = photoMilkChoiceByLabel(name);
  if (
    milkChoice &&
    food.userMilkTypeChoice &&
    food.userMilkTypeChoice !== "other" &&
    food.userMilkTypeChoice === milkChoice.id
  ) {
    return {
      ...stripPortionAnchor(food),
      displayName: milkChoice.displayName,
      normalizedName: milkChoice.normalizedName,
      identityLevel: "ingredient",
      preparationMethod: undefined,
      visibleIngredients: undefined,
      notes: undefined,
      nutritionMatch: null,
      otherMilkNotice: undefined,
      userMilkTypeChoice: milkChoice.id,
      uncertaintyReasons: food.uncertaintyReasons.filter((reason) =>
        reason !== PHOTO_MILK_OTHER_REASON && !isMilkTypeUncertainty(reason),
      ),
    };
  }

  if (normalizeFoodName(food.displayName) === normalizeFoodName(name)) {
    return { ...food, displayName: name };
  }

  const namedProfile = new LocalNutritionProvider().findByName(name);
  // Clear stale evidence, but only an exact whole-name catalog match can
  // downgrade an AI dish to an ingredient. Substrings such as "banana" in
  // "banana smoothie" are not enough. Use the original analysis so typing
  // through a valid ingredient cannot accidentally remove this safety gate.
  return {
    ...stripPortionAnchor(food),
    displayName: name,
    normalizedName: name,
    identityLevel: namedProfile
      ? namedProfile.composite ? "dish" : "ingredient"
      : originalFood.identityLevel,
    preparationMethod: undefined,
    visibleIngredients: undefined,
    notes: undefined,
    nutritionMatch: null,
  };
}

function roundPortion(value: number, unit: PortionUnit): number {
  const precision = unit === "g" || unit === "ml" ? 1 : 100;
  return Math.max(0.1, Math.round(value * precision) / precision);
}

function isRedundantAnchor(
  food: Pick<
    EditableFoodItem,
    "unit" | "portionMin" | "portionMax" | "originalPortionMin" | "originalPortionMax"
  >,
  anchor: PortionAnchor,
): boolean {
  return (
    anchor.unit === food.unit &&
    anchor.portionMin === food.portionMin &&
    anchor.portionMax === food.portionMax &&
    anchor.originalPortionMin === food.originalPortionMin &&
    anchor.originalPortionMax === food.originalPortionMax
  );
}

function resolveAnchor(food: EditableFoodItem): PortionAnchor | null {
  if (food.portionMin === null || food.portionMax === null) return null;
  if (isValidPortionAnchor(food.portionAnchor)) return food.portionAnchor;
  if (food.originalPortionMin === null || food.originalPortionMax === null) return null;
  return {
    unit: food.unit,
    portionMin: food.portionMin,
    portionMax: food.portionMax,
    originalPortionMin: food.originalPortionMin,
    originalPortionMax: food.originalPortionMax,
    unitScale: 1,
  };
}

export function assignEntrySource(
  items: EditableFoodItem[],
  analysis: FoodAnalysis | null,
): EditableFoodItem[] {
  const photoIds = new Set(createEditableFoodItems(analysis?.foods ?? []).map((item) => item.id));
  let changed = false;
  const next = items.map((item) => {
    if (item.entrySource) return item;
    changed = true;
    const entrySource = item.id.startsWith("manual-") || !photoIds.has(item.id) ? "manual" as const : "photo" as const;
    return { ...item, entrySource };
  });
  return changed ? next : items;
}

export function createEditableFoodItems(
  foods: ObservedFood[],
  matches: Array<NutritionMatch | null | undefined> = [],
): EditableFoodItem[] {
  return foods.map((food, index) => ({
    ...food,
    id: `${index}-${food.normalizedName.replace(/[^a-z0-9]+/gi, "-")}`,
    originalPortionMin: food.portionMin,
    originalPortionMax: food.portionMax,
    nutritionMatch: matches[index] ?? null,
  }));
}

export function applyPortionPreset(
  food: EditableFoodItem,
  preset: PortionPreset,
  profile?: NutritionProfile | null,
): EditableFoodItem {
  const factors: Record<PortionPreset, readonly [number, number]> = {
    small: [0.75, 0.75],
    regular: [1, 1],
    large: [1.25, 1.25],
  };
  const [minFactor, maxFactor] = factors[preset];

  // An unknown personal serving has no baseline from which a preset can be
  // calculated. Keep it unknown until the user supplies an amount.
  if (food.originalPortionMin === null || food.originalPortionMax === null) return food;

  const anchor = resolveAnchor(food) ?? {
    unit: food.unit,
    portionMin: food.originalPortionMin,
    portionMax: food.originalPortionMax,
    originalPortionMin: food.originalPortionMin,
    originalPortionMax: food.originalPortionMax,
    unitScale: 1,
  };
  const nextAnchorMin = anchor.originalPortionMin * minFactor;
  const nextAnchorMax = anchor.originalPortionMax * maxFactor;

  const effectiveProfile = profile ?? food.nutritionMatch?.profile ?? null;
  let scale = 1;
  if (anchor.unit !== food.unit) {
    const anchorFactor = effectiveProfile?.gramsPerUnit[anchor.unit];
    const displayFactor = effectiveProfile?.gramsPerUnit[food.unit];
    if (anchorFactor && displayFactor) {
      scale = anchorFactor / displayFactor;
    } else if (
      typeof anchor.unitScale === "number" &&
      Number.isFinite(anchor.unitScale) &&
      anchor.unitScale > 0
    ) {
      scale = anchor.unitScale;
    }
  }

  const portionMin = roundPortion(nextAnchorMin * scale, food.unit);
  const portionMax = roundPortion(nextAnchorMax * scale, food.unit);
  const nextAnchor: PortionAnchor = {
    unit: anchor.unit,
    portionMin: nextAnchorMin,
    portionMax: nextAnchorMax,
    originalPortionMin: anchor.originalPortionMin,
    originalPortionMax: anchor.originalPortionMax,
    ...(anchor.unit !== food.unit ? { unitScale: scale } : {}),
  };

  const next: EditableFoodItem = {
    ...stripPortionAnchor(food),
    portionMin,
    portionMax,
  };
  if (!isRedundantAnchor(next, nextAnchor)) {
    next.portionAnchor = nextAnchor;
  }
  return next;
}

export function convertPortionUnit(
  food: EditableFoodItem,
  nextUnit: PortionUnit,
  profile: NutritionProfile | null,
): EditableFoodItem {
  if (food.unit === nextUnit) return food;

  if (food.portionMin === null || food.portionMax === null) {
    return { ...stripPortionAnchor(food), unit: nextUnit };
  }

  const anchor = resolveAnchor(food) ?? {
    unit: food.unit,
    portionMin: food.portionMin,
    portionMax: food.portionMax,
    originalPortionMin: food.originalPortionMin ?? food.portionMin,
    originalPortionMax: food.originalPortionMax ?? food.portionMax,
    unitScale: 1,
  };

  const anchorFactor = profile?.gramsPerUnit[anchor.unit];
  const nextFactor = profile?.gramsPerUnit[nextUnit];
  const returningToAnchor =
    nextUnit === anchor.unit &&
    isValidPortionAnchor(food.portionAnchor) &&
    (!profile || Boolean(profile.gramsPerUnit[nextUnit] || profile.nutrientsPerUnit?.[nextUnit]));
  if (!returningToAnchor && (!anchorFactor || !nextFactor)) {
    const defaultMin = nextUnit === "g" || nextUnit === "ml" ? 100 : 1;
    const defaultMax = nextUnit === "g" || nextUnit === "ml" ? 150 : 2;
    return {
      ...stripPortionAnchor(food),
      unit: nextUnit,
      portionMin: defaultMin,
      portionMax: defaultMax,
      originalPortionMin: defaultMin,
      originalPortionMax: defaultMax,
    };
  }

  const scale = returningToAnchor ? 1 : anchorFactor! / nextFactor!;
  const portionMin = roundPortion(anchor.portionMin * scale, nextUnit);
  const portionMax = roundPortion(anchor.portionMax * scale, nextUnit);
  const originalPortionMin = roundPortion(anchor.originalPortionMin * scale, nextUnit);
  const originalPortionMax = roundPortion(anchor.originalPortionMax * scale, nextUnit);

  const nextAnchor: PortionAnchor = {
    unit: anchor.unit,
    portionMin: anchor.portionMin,
    portionMax: anchor.portionMax,
    originalPortionMin: anchor.originalPortionMin,
    originalPortionMax: anchor.originalPortionMax,
    ...(anchor.unit !== nextUnit ? { unitScale: scale } : {}),
  };

  const next: EditableFoodItem = {
    ...stripPortionAnchor(food),
    unit: nextUnit,
    portionMin,
    portionMax,
    originalPortionMin,
    originalPortionMax,
  };
  if (!isRedundantAnchor(next, nextAnchor)) {
    next.portionAnchor = nextAnchor;
  }
  return next;
}
