import {
  displayMatchesScaledPortion,
  effectiveFoodEstimate,
  effectivePortion,
  isValidPortionAnchor,
  normalizePortionNumber,
  roundDisplayPortion,
  type EffectivePortion,
  type FoodAnalysis,
  type FoodEstimate,
  type ObservedFood,
  type PortionAnchor,
  type PortionUnit,
} from "./food-analysis";
import type { NutritionMatch, NutritionProfile } from "@/lib/nutrition/types";
import { normalizeFoodName } from "@/lib/nutrition/canonical";
import { LocalNutritionProvider } from "@/lib/nutrition/local-provider";
import { isMilkTypeUncertainty, photoMilkChoiceByLabel, type UserMilkTypeChoice } from "@/lib/nutrition/photo-milk";
import { PHOTO_MILK_OTHER_REASON } from "@/lib/nutrition/negative-rules";

export {
  effectiveFoodEstimate,
  effectivePortion,
  isValidPortionAnchor,
  type EffectivePortion,
  type PortionAnchor,
};

export type PortionPreset = "small" | "regular" | "large";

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

export function hasKnownPortion<T extends ObservedFood>(food: T): food is T & FoodEstimate {
  return food.portionMin !== null && food.portionMax !== null;
}

function stripPortionAnchor<T extends EditableFoodItem>(food: T): T {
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
  return roundDisplayPortion(value, unit);
}

function anchorMatchesDisplayAtScale(
  item: Pick<
    EditableFoodItem,
    "unit" | "portionMin" | "portionMax" | "originalPortionMin" | "originalPortionMax"
  >,
  anchor: PortionAnchor,
  scale: number,
): boolean {
  if (
    item.portionMin === null ||
    item.portionMax === null ||
    item.originalPortionMin === null ||
    item.originalPortionMax === null
  ) {
    return false;
  }
  return (
    displayMatchesScaledPortion(anchor.portionMin, item.portionMin, scale, item.unit) &&
    displayMatchesScaledPortion(anchor.portionMax, item.portionMax, scale, item.unit) &&
    displayMatchesScaledPortion(
      anchor.originalPortionMin,
      item.originalPortionMin,
      scale,
      item.unit,
    ) &&
    displayMatchesScaledPortion(
      anchor.originalPortionMax,
      item.originalPortionMax,
      scale,
      item.unit,
    )
  );
}

function profileConversionScale(
  profile: NutritionProfile | null | undefined,
  fromUnit: PortionUnit,
  toUnit: PortionUnit,
): number | null {
  if (!profile) return null;
  const fromFactor = profile.gramsPerUnit[fromUnit];
  const toFactor = profile.gramsPerUnit[toUnit];
  if (
    typeof fromFactor !== "number" ||
    !Number.isFinite(fromFactor) ||
    fromFactor <= 0 ||
    typeof toFactor !== "number" ||
    !Number.isFinite(toFactor) ||
    toFactor <= 0
  ) {
    return null;
  }
  return fromFactor / toFactor;
}

function profileSupportsAnchorUnit(
  profile: NutritionProfile | null | undefined,
  unit: PortionUnit,
): boolean {
  if (!profile) return false;
  if (profile.nutrientsPerUnit?.[unit]) return true;
  const factor = profile.gramsPerUnit[unit];
  return typeof factor === "number" && Number.isFinite(factor) && factor > 0;
}

function projectItemToAnchorUnit<T extends EditableFoodItem>(
  item: T,
  anchor: PortionAnchor,
): T {
  const nextMin = roundPortion(anchor.portionMin, anchor.unit);
  const nextMax = roundPortion(anchor.portionMax, anchor.unit);
  const nextOrigMin = roundPortion(anchor.originalPortionMin, anchor.unit);
  const nextOrigMax = roundPortion(anchor.originalPortionMax, anchor.unit);
  const normalized: PortionAnchor = {
    unit: anchor.unit,
    portionMin: anchor.portionMin,
    portionMax: anchor.portionMax,
    originalPortionMin: anchor.originalPortionMin,
    originalPortionMax: anchor.originalPortionMax,
  };
  const next: T = {
    ...stripPortionAnchor(item),
    unit: anchor.unit,
    portionMin: nextMin,
    portionMax: nextMax,
    originalPortionMin: nextOrigMin,
    originalPortionMax: nextOrigMax,
  };
  if (!isRedundantAnchor(next, normalized)) {
    next.portionAnchor = normalized;
  }
  return next;
}

export interface AnchorReconcileOptions {
  /** Re-project display portions onto the new profile's gram scale (client async enrichment). */
  reprojectOnProfileChange?: boolean;
  /**
   * Preserve existing anchor and display when async resolution returns an
   * unresolved match (e.g. a pack-only sharing box scaled past 1 piece) so
   * effective portion and preset baseline remain recoverable.
   */
  preserveOnUnresolved?: boolean;
  /**
   * Server-trusted fallback profile (e.g. local or previous record profile). If
   * display bounds match this trusted fallback scale, allow re-projection onto
   * the authoritative catalog profile; otherwise drop unverified client anchors.
   */
  allowReprojectFromProfile?: NutritionProfile | null;
}

export function reconcilePortionAnchorWithProfile<T extends EditableFoodItem>(
  item: T,
  profile: NutritionProfile | null | undefined,
  options?: AnchorReconcileOptions,
): { item: T; anchorDropped: boolean } {
  if (item.portionAnchor === undefined) {
    return { item, anchorDropped: false };
  }
  if (
    !hasKnownPortion(item) ||
    item.originalPortionMin === null ||
    item.originalPortionMax === null ||
    !isValidPortionAnchor(item.portionAnchor)
  ) {
    return { item: stripPortionAnchor(item), anchorDropped: true };
  }

  const anchor = item.portionAnchor;
  if (anchor.unit === item.unit) {
    if (!anchorMatchesDisplayAtScale(item, anchor, 1)) {
      return { item: stripPortionAnchor(item), anchorDropped: true };
    }
    const normalized: PortionAnchor = {
      unit: anchor.unit,
      portionMin: anchor.portionMin,
      portionMax: anchor.portionMax,
      originalPortionMin: anchor.originalPortionMin,
      originalPortionMax: anchor.originalPortionMax,
    };
    const next = stripPortionAnchor(item);
    if (!isRedundantAnchor(next, normalized)) {
      next.portionAnchor = normalized;
    }
    return { item: next, anchorDropped: false };
  }

  const fallbackScale = profileConversionScale(
    options?.allowReprojectFromProfile,
    anchor.unit,
    item.unit,
  );
  const fallbackVerified =
    fallbackScale !== null && anchorMatchesDisplayAtScale(item, anchor, fallbackScale);

  const authoritativeScale = profileConversionScale(profile, anchor.unit, item.unit);
  if (authoritativeScale === null) {
    if (!profile) {
      if (options?.preserveOnUnresolved) {
        return { item, anchorDropped: false };
      }
      if (fallbackVerified && fallbackScale !== null) {
        return {
          item: {
            ...item,
            portionAnchor: {
              unit: anchor.unit,
              portionMin: anchor.portionMin,
              portionMax: anchor.portionMax,
              originalPortionMin: anchor.originalPortionMin,
              originalPortionMax: anchor.originalPortionMax,
              unitScale: fallbackScale,
            },
          },
          anchorDropped: false,
        };
      }
      return { item: stripPortionAnchor(item), anchorDropped: true };
    }
    // New profile cannot convert into the displayed unit, but still supports
    // the semantic anchor unit: revert display to anchor.unit instead of losing
    // the effective portion or preset baseline.
    if (
      (options?.reprojectOnProfileChange || fallbackVerified) &&
      profileSupportsAnchorUnit(profile, anchor.unit)
    ) {
      return { item: projectItemToAnchorUnit(item, anchor), anchorDropped: false };
    }
    return { item: stripPortionAnchor(item), anchorDropped: true };
  }

  if (anchorMatchesDisplayAtScale(item, anchor, authoritativeScale)) {
    return {
      item: {
        ...item,
        portionAnchor: {
          unit: anchor.unit,
          portionMin: anchor.portionMin,
          portionMax: anchor.portionMax,
          originalPortionMin: anchor.originalPortionMin,
          originalPortionMax: anchor.originalPortionMax,
          unitScale: authoritativeScale,
        },
      },
      anchorDropped: false,
    };
  }

  const canReproject = Boolean(options?.reprojectOnProfileChange) || fallbackVerified;
  if (!canReproject) {
    return { item: stripPortionAnchor(item), anchorDropped: true };
  }

  const nextMin = roundPortion(anchor.portionMin * authoritativeScale, item.unit);
  const nextMax = roundPortion(anchor.portionMax * authoritativeScale, item.unit);
  const nextOrigMin = roundPortion(anchor.originalPortionMin * authoritativeScale, item.unit);
  const nextOrigMax = roundPortion(anchor.originalPortionMax * authoritativeScale, item.unit);
  if (nextMax > 5000 || nextOrigMax > 5000) {
    if (profileSupportsAnchorUnit(profile, anchor.unit)) {
      return { item: projectItemToAnchorUnit(item, anchor), anchorDropped: false };
    }
    return { item: stripPortionAnchor(item), anchorDropped: true };
  }

  return {
    item: {
      ...item,
      portionMin: nextMin,
      portionMax: nextMax,
      originalPortionMin: nextOrigMin,
      originalPortionMax: nextOrigMax,
      portionAnchor: {
        unit: anchor.unit,
        portionMin: anchor.portionMin,
        portionMax: anchor.portionMax,
        originalPortionMin: anchor.originalPortionMin,
        originalPortionMax: anchor.originalPortionMax,
        unitScale: authoritativeScale,
      },
    },
    anchorDropped: false,
  };
}

/**
 * Preserves a previously saved `portionAnchor` when an older frontend/tab
 * submits an edit (e.g. journal note or time change) without knowing about the
 * `portionAnchor` field, provided the displayed food identity and bounds did
 * not change.
 */
export function preservePreviousPortionAnchor<T extends EditableFoodItem>(
  item: T,
  previous: EditableFoodItem | null | undefined,
): T {
  if (item.portionAnchor !== undefined || !previous || !isValidPortionAnchor(previous.portionAnchor)) {
    return item;
  }
  if (
    !hasKnownPortion(item) ||
    item.originalPortionMin === null ||
    item.originalPortionMax === null
  ) {
    return item;
  }
  const sameDisplayedItem =
    item.id === previous.id &&
    item.displayName === previous.displayName &&
    item.identityLevel === previous.identityLevel &&
    item.unit === previous.unit &&
    item.portionMin === previous.portionMin &&
    item.portionMax === previous.portionMax &&
    item.originalPortionMin === previous.originalPortionMin &&
    item.originalPortionMax === previous.originalPortionMax &&
    (item.preparationMethod ?? "") === (previous.preparationMethod ?? "") &&
    (item.notes ?? "") === (previous.notes ?? "") &&
    item.userMilkTypeChoice === previous.userMilkTypeChoice &&
    (item.visibleIngredients ?? []).join("\u0000") ===
      (previous.visibleIngredients ?? []).join("\u0000");
  if (!sameDisplayedItem) return item;
  return {
    ...item,
    portionAnchor: previous.portionAnchor,
  };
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

function normalizeNullablePortion(value: number | null): number | null {
  return value === null ? null : normalizePortionNumber(value);
}

function normalizePortionAnchor(anchor: PortionAnchor): PortionAnchor {
  return {
    unit: anchor.unit,
    portionMin: normalizePortionNumber(anchor.portionMin),
    portionMax: normalizePortionNumber(anchor.portionMax),
    originalPortionMin: normalizePortionNumber(anchor.originalPortionMin),
    originalPortionMax: normalizePortionNumber(anchor.originalPortionMax),
    ...(anchor.unitScale !== undefined ? { unitScale: anchor.unitScale } : {}),
  };
}

export function normalizeEditableFoodPortions<T extends EditableFoodItem>(food: T): T {
  const portionMin = normalizeNullablePortion(food.portionMin);
  const portionMax = normalizeNullablePortion(food.portionMax);
  const originalPortionMin = normalizeNullablePortion(food.originalPortionMin);
  const originalPortionMax = normalizeNullablePortion(food.originalPortionMax);
  const anchor = isValidPortionAnchor(food.portionAnchor)
    ? normalizePortionAnchor(food.portionAnchor)
    : food.portionAnchor;
  const anchorChanged = Boolean(
    anchor &&
    food.portionAnchor &&
    (anchor.portionMin !== food.portionAnchor.portionMin ||
      anchor.portionMax !== food.portionAnchor.portionMax ||
      anchor.originalPortionMin !== food.portionAnchor.originalPortionMin ||
      anchor.originalPortionMax !== food.portionAnchor.originalPortionMax),
  );
  if (
    portionMin === food.portionMin &&
    portionMax === food.portionMax &&
    originalPortionMin === food.originalPortionMin &&
    originalPortionMax === food.originalPortionMax &&
    !anchorChanged
  ) {
    return food;
  }
  return {
    ...food,
    portionMin,
    portionMax,
    originalPortionMin,
    originalPortionMax,
    ...(anchor !== undefined ? { portionAnchor: anchor } : {}),
  };
}

function resolveAnchor(food: EditableFoodItem): PortionAnchor | null {
  if (food.portionMin === null || food.portionMax === null) return null;
  if (isValidPortionAnchor(food.portionAnchor)) {
    return normalizePortionAnchor(food.portionAnchor);
  }
  if (food.originalPortionMin === null || food.originalPortionMax === null) return null;
  return {
    unit: food.unit,
    portionMin: normalizePortionNumber(food.portionMin),
    portionMax: normalizePortionNumber(food.portionMax),
    originalPortionMin: normalizePortionNumber(food.originalPortionMin),
    originalPortionMax: normalizePortionNumber(food.originalPortionMax),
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
  return foods.map((food, index) => {
    const portionMin = normalizeNullablePortion(food.portionMin);
    const portionMax = normalizeNullablePortion(food.portionMax);
    return {
      ...food,
      portionMin,
      portionMax,
      id: `${index}-${food.normalizedName.replace(/[^a-z0-9]+/gi, "-")}`,
      originalPortionMin: portionMin,
      originalPortionMax: portionMax,
      nutritionMatch: matches[index] ?? null,
    };
  });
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
  const nextAnchorMin = normalizePortionNumber(anchor.originalPortionMin * minFactor);
  const nextAnchorMax = normalizePortionNumber(anchor.originalPortionMax * maxFactor);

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
    portionMin: normalizePortionNumber(food.portionMin),
    portionMax: normalizePortionNumber(food.portionMax),
    originalPortionMin: normalizePortionNumber(food.originalPortionMin ?? food.portionMin),
    originalPortionMax: normalizePortionNumber(food.originalPortionMax ?? food.portionMax),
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
