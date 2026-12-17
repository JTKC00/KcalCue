import {
  displayMatchesScaledPortion,
  effectiveFoodEstimate,
  effectivePortion,
  isPortionAnchorConsistentWithDisplay,
  isValidPortionAnchor,
  normalizePortionNumber,
  portionUnits,
  roundDisplayPortion,
  type EffectivePortion,
  type FoodAnalysis,
  type FoodEstimate,
  type ObservedFood,
  type PortionAnchor,
  type PortionUnit,
} from "./food-analysis";
import type { NutritionMatch, NutritionProfile } from "@/lib/nutrition/types";
import {
  normalizeFoodName,
  type MealPlantMilkContext,
} from "@/lib/nutrition/canonical";
import {
  CATALOG_PROFILE_ID_PREFIX,
  mergeCompatibleGramsPerUnit,
} from "@/lib/nutrition/catalog-entry";
import { LocalNutritionProvider } from "@/lib/nutrition/local-provider";
import {
  photoMilkChoiceByLabel,
  stripMilkTypeUncertaintyReasons,
  stripMilkTypeUncertaintyText,
  type UserMilkTypeChoice,
} from "@/lib/nutrition/photo-milk";
import { PHOTO_MILK_OTHER_REASON } from "@/lib/nutrition/negative-rules";

export {
  effectiveFoodEstimate,
  effectivePortion,
  isValidPortionAnchor,
  type EffectivePortion,
  type PortionAnchor,
};

export type PortionPreset = "small" | "regular" | "large";

const MAX_PORTION = 5000;

export interface UnitPortionSnapshot {
  unit: PortionUnit;
  portionMin: number;
  portionMax: number;
  originalPortionMin: number;
  originalPortionMax: number;
  portionAnchor?: PortionAnchor;
}

export type UnknownPortionReason = "unconvertible_switch" | "user_cleared";

export interface ItemUnitPortionMemory {
  byUnit: Partial<Record<PortionUnit, UnitPortionSnapshot>>;
  unknownReason?: UnknownPortionReason;
  lastKnownUnit?: PortionUnit;
  suppressOriginalFallback?: true;
}

export type UnitPortionMemory = Record<string, ItemUnitPortionMemory>;

export interface ConvertPortionUnitOptions {
  memory?: ItemUnitPortionMemory;
  originalItem?: Pick<
    EditableFoodItem,
    | "id"
    | "displayName"
    | "unit"
    | "portionMin"
    | "portionMax"
    | "originalPortionMin"
    | "originalPortionMax"
    | "portionAnchor"
  > | null;
}

export interface ConvertPortionUnitResult {
  item: EditableFoodItem;
  memory?: ItemUnitPortionMemory;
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

export function hasKnownPortion<T extends ObservedFood>(
  food: T
): food is T & FoodEstimate {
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
  originalFood: ObservedFood = food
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
      displayName: name,
      normalizedName: milkChoice.normalizedName,
      identityLevel: "ingredient",
      preparationMethod: undefined,
      visibleIngredients: undefined,
      notes: stripMilkTypeUncertaintyText(food.notes),
      nutritionMatch: null,
      otherMilkNotice: undefined,
      userMilkTypeChoice: milkChoice.id,
      uncertaintyReasons: stripMilkTypeUncertaintyReasons(
        food.uncertaintyReasons,
        PHOTO_MILK_OTHER_REASON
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
      ? namedProfile.composite
        ? "dish"
        : "ingredient"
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

function scaledPortionsWithinCeiling(
  portions: Pick<PortionAnchor, "portionMax" | "originalPortionMax">,
  scale: number,
  targetUnit: PortionUnit
): boolean {
  if (!Number.isFinite(scale) || scale <= 0) return false;
  const nextMax = roundPortion(portions.portionMax * scale, targetUnit);
  const nextOrigMax = roundPortion(
    portions.originalPortionMax * scale,
    targetUnit
  );
  return nextMax <= MAX_PORTION && nextOrigMax <= MAX_PORTION;
}

function anchorMatchesDisplayAtScale(
  item: Pick<
    EditableFoodItem,
    | "unit"
    | "portionMin"
    | "portionMax"
    | "originalPortionMin"
    | "originalPortionMax"
  >,
  anchor: PortionAnchor,
  scale: number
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
    displayMatchesScaledPortion(
      anchor.portionMin,
      item.portionMin,
      scale,
      item.unit
    ) &&
    displayMatchesScaledPortion(
      anchor.portionMax,
      item.portionMax,
      scale,
      item.unit
    ) &&
    displayMatchesScaledPortion(
      anchor.originalPortionMin,
      item.originalPortionMin,
      scale,
      item.unit
    ) &&
    displayMatchesScaledPortion(
      anchor.originalPortionMax,
      item.originalPortionMax,
      scale,
      item.unit
    )
  );
}

function profileConversionScale(
  profile: NutritionProfile | null | undefined,
  fromUnit: PortionUnit,
  toUnit: PortionUnit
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
  unit: PortionUnit
): boolean {
  if (!profile) return false;
  if (profile.nutrientsPerUnit?.[unit]) return true;
  const factor = profile.gramsPerUnit[unit];
  return typeof factor === "number" && Number.isFinite(factor) && factor > 0;
}

function projectItemToAnchorUnit<T extends EditableFoodItem>(
  item: T,
  anchor: PortionAnchor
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
  options?: AnchorReconcileOptions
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
    item.unit
  );
  const fallbackVerified =
    fallbackScale !== null &&
    anchorMatchesDisplayAtScale(item, anchor, fallbackScale);

  const authoritativeScale = profileConversionScale(
    profile,
    anchor.unit,
    item.unit
  );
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
      return {
        item: projectItemToAnchorUnit(item, anchor),
        anchorDropped: false,
      };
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

  const canReproject =
    Boolean(options?.reprojectOnProfileChange) || fallbackVerified;
  if (!canReproject) {
    return { item: stripPortionAnchor(item), anchorDropped: true };
  }

  const nextMin = roundPortion(
    anchor.portionMin * authoritativeScale,
    item.unit
  );
  const nextMax = roundPortion(
    anchor.portionMax * authoritativeScale,
    item.unit
  );
  const nextOrigMin = roundPortion(
    anchor.originalPortionMin * authoritativeScale,
    item.unit
  );
  const nextOrigMax = roundPortion(
    anchor.originalPortionMax * authoritativeScale,
    item.unit
  );
  if (nextMax > MAX_PORTION || nextOrigMax > MAX_PORTION) {
    if (profileSupportsAnchorUnit(profile, anchor.unit)) {
      return {
        item: projectItemToAnchorUnit(item, anchor),
        anchorDropped: false,
      };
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
  previous: EditableFoodItem | null | undefined
): T {
  if (
    item.portionAnchor !== undefined ||
    !previous ||
    !isValidPortionAnchor(previous.portionAnchor)
  ) {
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
    | "unit"
    | "portionMin"
    | "portionMax"
    | "originalPortionMin"
    | "originalPortionMax"
  >,
  anchor: PortionAnchor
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

export function normalizeEditableFoodPortions<T extends EditableFoodItem>(
  food: T
): T {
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
      anchor.originalPortionMax !== food.portionAnchor.originalPortionMax)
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
  if (food.originalPortionMin === null || food.originalPortionMax === null)
    return null;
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
  analysis: FoodAnalysis | null
): EditableFoodItem[] {
  const photoIds = new Set(
    createEditableFoodItems(analysis?.foods ?? []).map((item) => item.id)
  );
  let changed = false;
  const next = items.map((item) => {
    if (item.entrySource) return item;
    changed = true;
    const entrySource =
      item.id.startsWith("manual-") || !photoIds.has(item.id)
        ? ("manual" as const)
        : ("photo" as const);
    return { ...item, entrySource };
  });
  return changed ? next : items;
}

export function createEditableFoodItems(
  foods: ObservedFood[],
  matches: Array<NutritionMatch | null | undefined> = []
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
  profile?: NutritionProfile | null
): EditableFoodItem {
  const factors: Record<PortionPreset, readonly [number, number]> = {
    small: [0.75, 0.75],
    regular: [1, 1],
    large: [1.25, 1.25],
  };
  const [minFactor, maxFactor] = factors[preset];

  // An unknown personal serving has no baseline from which a preset can be
  // calculated. Keep it unknown until the user supplies an amount.
  if (food.originalPortionMin === null || food.originalPortionMax === null)
    return food;

  const anchor = resolveAnchor(food) ?? {
    unit: food.unit,
    portionMin: food.originalPortionMin,
    portionMax: food.originalPortionMax,
    originalPortionMin: food.originalPortionMin,
    originalPortionMax: food.originalPortionMax,
    unitScale: 1,
  };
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

  const maxAnchorPortion = Math.min(MAX_PORTION, MAX_PORTION / scale);
  const nextAnchorMin = normalizePortionNumber(
    Math.min(anchor.originalPortionMin * minFactor, maxAnchorPortion)
  );
  const nextAnchorMax = normalizePortionNumber(
    Math.min(anchor.originalPortionMax * maxFactor, maxAnchorPortion)
  );

  const portionMin = Math.min(
    MAX_PORTION,
    roundPortion(nextAnchorMin * scale, food.unit)
  );
  const portionMax = Math.min(
    MAX_PORTION,
    roundPortion(nextAnchorMax * scale, food.unit)
  );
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
  if (
    !isRedundantAnchor(next, nextAnchor) &&
    isValidPortionAnchor(nextAnchor) &&
    nextAnchor.portionMax <= MAX_PORTION &&
    nextAnchor.originalPortionMax <= MAX_PORTION &&
    isPortionAnchorConsistentWithDisplay({
      ...next,
      portionAnchor: nextAnchor,
    })
  ) {
    next.portionAnchor = nextAnchor;
  }
  return next;
}

function isValidUnitPortionSnapshot(
  snapshot: UnitPortionSnapshot | null | undefined,
  expectedUnit?: PortionUnit
): snapshot is UnitPortionSnapshot {
  if (!snapshot) return false;
  if (expectedUnit !== undefined && snapshot.unit !== expectedUnit)
    return false;
  if (
    !Number.isFinite(snapshot.portionMin) ||
    !Number.isFinite(snapshot.portionMax) ||
    !Number.isFinite(snapshot.originalPortionMin) ||
    !Number.isFinite(snapshot.originalPortionMax) ||
    snapshot.portionMin <= 0 ||
    snapshot.portionMax < snapshot.portionMin ||
    snapshot.portionMax > MAX_PORTION ||
    snapshot.originalPortionMin <= 0 ||
    snapshot.originalPortionMax < snapshot.originalPortionMin ||
    snapshot.originalPortionMax > MAX_PORTION
  ) {
    return false;
  }
  if (snapshot.portionAnchor !== undefined) {
    return (
      isValidPortionAnchor(snapshot.portionAnchor) &&
      isPortionAnchorConsistentWithDisplay(snapshot)
    );
  }
  return true;
}

function compactItemUnitMemory(
  memory: ItemUnitPortionMemory | undefined
): ItemUnitPortionMemory | undefined {
  if (!memory) return undefined;
  const entries = Object.entries(memory.byUnit).filter(([, snap]) =>
    isValidUnitPortionSnapshot(snap)
  );
  const byUnit = Object.fromEntries(entries) as Partial<
    Record<PortionUnit, UnitPortionSnapshot>
  >;
  const lastKnownUnit =
    memory.unknownReason === "unconvertible_switch" &&
    memory.lastKnownUnit &&
    isValidUnitPortionSnapshot(
      byUnit[memory.lastKnownUnit],
      memory.lastKnownUnit
    )
      ? memory.lastKnownUnit
      : undefined;
  if (
    entries.length === 0 &&
    memory.unknownReason === undefined &&
    !memory.suppressOriginalFallback
  ) {
    return undefined;
  }
  return {
    byUnit,
    ...(memory.unknownReason !== undefined
      ? { unknownReason: memory.unknownReason }
      : {}),
    ...(lastKnownUnit !== undefined ? { lastKnownUnit } : {}),
    ...(memory.suppressOriginalFallback
      ? { suppressOriginalFallback: true }
      : {}),
  };
}

function snapshotFromAnchor(anchor: PortionAnchor): UnitPortionSnapshot {
  const normalized = normalizePortionAnchor(anchor);
  const portionMin = roundPortion(normalized.portionMin, normalized.unit);
  const portionMax = roundPortion(normalized.portionMax, normalized.unit);
  const originalPortionMin = roundPortion(
    normalized.originalPortionMin,
    normalized.unit
  );
  const originalPortionMax = roundPortion(
    normalized.originalPortionMax,
    normalized.unit
  );
  const sameUnitAnchor: PortionAnchor = {
    unit: normalized.unit,
    portionMin: normalized.portionMin,
    portionMax: normalized.portionMax,
    originalPortionMin: normalized.originalPortionMin,
    originalPortionMax: normalized.originalPortionMax,
  };
  const snap: UnitPortionSnapshot = {
    unit: normalized.unit,
    portionMin,
    portionMax,
    originalPortionMin,
    originalPortionMax,
  };
  if (!isRedundantAnchor(snap, sameUnitAnchor)) {
    snap.portionAnchor = sameUnitAnchor;
  }
  return snap;
}

export function recordItemUnitSnapshots(
  memory: ItemUnitPortionMemory | undefined,
  food: EditableFoodItem
): ItemUnitPortionMemory {
  const nextByUnit: Partial<Record<PortionUnit, UnitPortionSnapshot>> = {
    ...(memory?.byUnit ?? {}),
  };
  if (hasKnownPortion(food)) {
    const portionMin = normalizePortionNumber(food.portionMin);
    const portionMax = normalizePortionNumber(food.portionMax);
    const originalPortionMin = normalizePortionNumber(
      food.originalPortionMin ?? food.portionMin
    );
    const originalPortionMax = normalizePortionNumber(
      food.originalPortionMax ?? food.portionMax
    );
    const currentSnap: UnitPortionSnapshot = {
      unit: food.unit,
      portionMin,
      portionMax,
      originalPortionMin,
      originalPortionMax,
    };
    if (
      isValidPortionAnchor(food.portionAnchor) &&
      isPortionAnchorConsistentWithDisplay(food)
    ) {
      const normalizedAnchor = normalizePortionAnchor(food.portionAnchor);
      if (!isRedundantAnchor(currentSnap, normalizedAnchor)) {
        currentSnap.portionAnchor = normalizedAnchor;
      }
      if (normalizedAnchor.unit !== food.unit) {
        nextByUnit[normalizedAnchor.unit] =
          snapshotFromAnchor(normalizedAnchor);
      }
    }
    nextByUnit[food.unit] = currentSnap;
  }
  return {
    byUnit: nextByUnit,
    ...(memory?.suppressOriginalFallback
      ? { suppressOriginalFallback: true }
      : {}),
  };
}

export function markUserClearedPortionMemory(): ItemUnitPortionMemory {
  return {
    byUnit: {},
    unknownReason: "user_cleared",
    suppressOriginalFallback: true,
  };
}

export function pruneConvertibleUnitMemory(
  memory: ItemUnitPortionMemory | undefined,
  activeUnit: PortionUnit,
  profile: NutritionProfile | null | undefined,
  options?: { preserveUnknownReason?: boolean }
): ItemUnitPortionMemory | undefined {
  if (!memory) return undefined;
  const nextByUnit: Partial<Record<PortionUnit, UnitPortionSnapshot>> = {};
  for (const [unitKey, snap] of Object.entries(memory.byUnit) as Array<
    [PortionUnit, UnitPortionSnapshot | undefined]
  >) {
    if (!isValidUnitPortionSnapshot(snap, unitKey)) continue;
    if (unitKey === activeUnit) continue;
    if (profileConversionScale(profile, activeUnit, unitKey) !== null) continue;
    nextByUnit[unitKey] = snap;
  }
  return compactItemUnitMemory({
    byUnit: nextByUnit,
    ...(options?.preserveUnknownReason && memory.unknownReason !== undefined
      ? { unknownReason: memory.unknownReason }
      : {}),
    ...(memory.suppressOriginalFallback
      ? { suppressOriginalFallback: true }
      : {}),
  });
}

export function reconcileUnitMemoryWithProfile(
  memory: ItemUnitPortionMemory | undefined,
  activeUnit: PortionUnit,
  hasPortion: boolean,
  profile: NutritionProfile | null | undefined
): ItemUnitPortionMemory | undefined {
  if (!memory) return undefined;
  const nextByUnit: Partial<Record<PortionUnit, UnitPortionSnapshot>> = {};
  for (const [unitKey, snap] of Object.entries(memory.byUnit) as Array<
    [PortionUnit, UnitPortionSnapshot | undefined]
  >) {
    if (!isValidUnitPortionSnapshot(snap, unitKey)) continue;
    if (
      hasPortion &&
      (unitKey === activeUnit ||
        profileConversionScale(profile, activeUnit, unitKey) !== null)
    ) {
      continue;
    }
    if (snap.portionAnchor && snap.portionAnchor.unit !== snap.unit) {
      const scale = profileConversionScale(
        profile,
        snap.portionAnchor.unit,
        snap.unit
      );
      if (
        scale === null ||
        !anchorMatchesDisplayAtScale(snap, snap.portionAnchor, scale)
      ) {
        if (!nextByUnit[snap.portionAnchor.unit]) {
          nextByUnit[snap.portionAnchor.unit] = snapshotFromAnchor(
            snap.portionAnchor
          );
        }
        continue;
      }
    }
    nextByUnit[unitKey] = snap;
  }
  return compactItemUnitMemory({
    byUnit: nextByUnit,
    ...(memory.unknownReason !== undefined
      ? { unknownReason: memory.unknownReason }
      : {}),
    ...(memory.lastKnownUnit !== undefined
      ? { lastKnownUnit: memory.lastKnownUnit }
      : {}),
    ...(memory.suppressOriginalFallback
      ? { suppressOriginalFallback: true }
      : {}),
  });
}

function restoreItemFromSnapshot(
  food: EditableFoodItem,
  snapshot: UnitPortionSnapshot,
  profile: NutritionProfile | null
): EditableFoodItem {
  const base: EditableFoodItem = {
    ...stripPortionAnchor(food),
    unit: snapshot.unit,
    portionMin: normalizePortionNumber(snapshot.portionMin),
    portionMax: normalizePortionNumber(snapshot.portionMax),
    originalPortionMin: normalizePortionNumber(snapshot.originalPortionMin),
    originalPortionMax: normalizePortionNumber(snapshot.originalPortionMax),
  };
  if (snapshot.portionAnchor && isValidPortionAnchor(snapshot.portionAnchor)) {
    const normalizedAnchor = normalizePortionAnchor(snapshot.portionAnchor);
    if (!isRedundantAnchor(base, normalizedAnchor)) {
      base.portionAnchor = normalizedAnchor;
    }
  }
  if (base.portionAnchor && base.portionAnchor.unit !== base.unit && profile) {
    return reconcilePortionAnchorWithProfile(base, profile, {
      preserveOnUnresolved: true,
    }).item;
  }
  return base;
}

function originalItemFallbackSnapshot(
  food: EditableFoodItem,
  nextUnit: PortionUnit,
  originalItem: ConvertPortionUnitOptions["originalItem"]
): UnitPortionSnapshot | null {
  if (!originalItem) return null;
  if (originalItem.id !== food.id) return null;
  if (
    normalizeFoodName(originalItem.displayName) !==
    normalizeFoodName(food.displayName)
  ) {
    return null;
  }
  if (originalItem.unit !== nextUnit) return null;
  if (originalItem.portionMin === null || originalItem.portionMax === null)
    return null;
  const portionMin = normalizePortionNumber(originalItem.portionMin);
  const portionMax = normalizePortionNumber(originalItem.portionMax);
  const originalPortionMin = normalizePortionNumber(
    originalItem.originalPortionMin ?? portionMin
  );
  const originalPortionMax = normalizePortionNumber(
    originalItem.originalPortionMax ?? portionMax
  );
  const snap: UnitPortionSnapshot = {
    unit: nextUnit,
    portionMin,
    portionMax,
    originalPortionMin,
    originalPortionMax,
    ...(isValidPortionAnchor(originalItem.portionAnchor) &&
    isPortionAnchorConsistentWithDisplay(originalItem)
      ? { portionAnchor: normalizePortionAnchor(originalItem.portionAnchor) }
      : {}),
  };
  return isValidUnitPortionSnapshot(snap, nextUnit) ? snap : null;
}

function canScaleSnapshotToUnit(
  snap: UnitPortionSnapshot,
  nextUnit: PortionUnit,
  profile: NutritionProfile | null
): boolean {
  if (!profile) return false;
  const snapScale = profileConversionScale(profile, snap.unit, nextUnit);
  if (snapScale === null) return false;
  if (snap.portionAnchor && isValidPortionAnchor(snap.portionAnchor)) {
    if (snap.portionAnchor.unit === snap.unit) {
      return scaledPortionsWithinCeiling(
        snap.portionAnchor,
        snapScale,
        nextUnit
      );
    }
    const snapAnchorScale = profileConversionScale(
      profile,
      snap.portionAnchor.unit,
      snap.unit
    );
    if (
      snapAnchorScale !== null &&
      anchorMatchesDisplayAtScale(snap, snap.portionAnchor, snapAnchorScale)
    ) {
      if (snap.portionAnchor.unit === nextUnit) {
        return scaledPortionsWithinCeiling(snap.portionAnchor, 1, nextUnit);
      }
      const anchorToNextScale = profileConversionScale(
        profile,
        snap.portionAnchor.unit,
        nextUnit
      );
      if (anchorToNextScale !== null) {
        return scaledPortionsWithinCeiling(
          snap.portionAnchor,
          anchorToNextScale,
          nextUnit
        );
      }
    }
  }
  return scaledPortionsWithinCeiling(snap, snapScale, nextUnit);
}

function findConvertibleRememberedSnapshot(
  byUnit: Partial<Record<PortionUnit, UnitPortionSnapshot>>,
  nextUnit: PortionUnit,
  profile: NutritionProfile | null
): UnitPortionSnapshot | null {
  if (!profile || !profile.gramsPerUnit[nextUnit]) return null;
  const priority: PortionUnit[] = ["g", "ml", "bowl", "cup", "piece"];
  for (const unit of priority) {
    const snap = byUnit[unit];
    if (!isValidUnitPortionSnapshot(snap, unit)) continue;
    if (canScaleSnapshotToUnit(snap, nextUnit, profile)) {
      return snap;
    }
  }
  return null;
}

function convertKnownItemUsingScale(
  food: EditableFoodItem,
  anchor: PortionAnchor,
  nextUnit: PortionUnit,
  scale: number
): EditableFoodItem {
  const portionMin = roundPortion(anchor.portionMin * scale, nextUnit);
  const portionMax = roundPortion(anchor.portionMax * scale, nextUnit);
  const originalPortionMin = roundPortion(
    anchor.originalPortionMin * scale,
    nextUnit
  );
  const originalPortionMax = roundPortion(
    anchor.originalPortionMax * scale,
    nextUnit
  );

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

export function convertPortionUnitWithMemory(
  food: EditableFoodItem,
  nextUnit: PortionUnit,
  profile: NutritionProfile | null,
  options?: ConvertPortionUnitOptions
): ConvertPortionUnitResult {
  const memory = options?.memory;
  if (food.unit === nextUnit) {
    return { item: food, memory: compactItemUnitMemory(memory) };
  }

  if (food.portionMin === null || food.portionMax === null) {
    if (memory?.unknownReason === "unconvertible_switch") {
      const remembered = memory.byUnit[nextUnit];
      if (isValidUnitPortionSnapshot(remembered, nextUnit)) {
        const restored = restoreItemFromSnapshot(food, remembered, profile);
        const nextMemory = compactItemUnitMemory({
          byUnit: memory.byUnit,
          ...(memory.suppressOriginalFallback
            ? { suppressOriginalFallback: true }
            : {}),
        });
        return { item: restored, memory: nextMemory };
      }

      const convertibleSnap = findConvertibleRememberedSnapshot(
        memory.byUnit,
        nextUnit,
        profile
      );
      if (convertibleSnap) {
        const restoredBase = restoreItemFromSnapshot(
          food,
          convertibleSnap,
          profile
        );
        const converted = convertPortionUnitWithMemory(
          restoredBase,
          nextUnit,
          profile,
          {
            memory: compactItemUnitMemory({
              byUnit: memory.byUnit,
              ...(memory.suppressOriginalFallback
                ? { suppressOriginalFallback: true }
                : {}),
            }),
            originalItem: options?.originalItem,
          }
        );
        return converted;
      }

      if (!memory.suppressOriginalFallback) {
        const originalSnap = originalItemFallbackSnapshot(
          food,
          nextUnit,
          options?.originalItem
        );
        if (originalSnap) {
          const restored = restoreItemFromSnapshot(food, originalSnap, profile);
          const nextMemory = compactItemUnitMemory({
            byUnit: memory.byUnit,
          });
          return { item: restored, memory: nextMemory };
        }
      }

      return {
        item: {
          ...stripPortionAnchor(food),
          unit: nextUnit,
          portionMin: null,
          portionMax: null,
          originalPortionMin: null,
          originalPortionMax: null,
        },
        memory: compactItemUnitMemory(memory),
      };
    }

    return {
      item: { ...stripPortionAnchor(food), unit: nextUnit },
      memory: compactItemUnitMemory(memory),
    };
  }

  const anchor = resolveAnchor(food) ?? {
    unit: food.unit,
    portionMin: normalizePortionNumber(food.portionMin),
    portionMax: normalizePortionNumber(food.portionMax),
    originalPortionMin: normalizePortionNumber(
      food.originalPortionMin ?? food.portionMin
    ),
    originalPortionMax: normalizePortionNumber(
      food.originalPortionMax ?? food.portionMax
    ),
    unitScale: 1,
  };

  const returningToAnchor =
    nextUnit === anchor.unit &&
    isValidPortionAnchor(food.portionAnchor) &&
    (!profile ||
      Boolean(
        profile.gramsPerUnit[nextUnit] || profile.nutrientsPerUnit?.[nextUnit]
      ));
  const conversionScale = returningToAnchor
    ? 1
    : profileConversionScale(profile, anchor.unit, nextUnit);
  const canConvertWithinCeiling =
    conversionScale !== null &&
    scaledPortionsWithinCeiling(anchor, conversionScale, nextUnit);
  if (!canConvertWithinCeiling) {
    const recorded = recordItemUnitSnapshots(memory, food);
    const remembered = recorded.byUnit[nextUnit];
    if (isValidUnitPortionSnapshot(remembered, nextUnit)) {
      return {
        item: restoreItemFromSnapshot(food, remembered, profile),
        memory: compactItemUnitMemory(recorded),
      };
    }

    const convertibleSnap = findConvertibleRememberedSnapshot(
      recorded.byUnit,
      nextUnit,
      profile
    );
    if (convertibleSnap) {
      const restoredBase = restoreItemFromSnapshot(
        food,
        convertibleSnap,
        profile
      );
      return convertPortionUnitWithMemory(restoredBase, nextUnit, profile, {
        memory: compactItemUnitMemory(recorded),
        originalItem: options?.originalItem,
      });
    }

    if (!recorded.suppressOriginalFallback) {
      const originalSnap = originalItemFallbackSnapshot(
        food,
        nextUnit,
        options?.originalItem
      );
      if (originalSnap) {
        return {
          item: restoreItemFromSnapshot(food, originalSnap, profile),
          memory: compactItemUnitMemory(recorded),
        };
      }
    }

    return {
      item: {
        ...stripPortionAnchor(food),
        unit: nextUnit,
        portionMin: null,
        portionMax: null,
        originalPortionMin: null,
        originalPortionMax: null,
      },
      memory: compactItemUnitMemory({
        ...recorded,
        unknownReason: "unconvertible_switch",
        lastKnownUnit: food.unit,
      }),
    };
  }

  const next = convertKnownItemUsingScale(
    food,
    anchor,
    nextUnit,
    conversionScale
  );
  return {
    item: next,
    memory: pruneConvertibleUnitMemory(memory, nextUnit, profile),
  };
}

export function convertPortionUnit(
  food: EditableFoodItem,
  nextUnit: PortionUnit,
  profile: NutritionProfile | null,
  options?: ConvertPortionUnitOptions
): EditableFoodItem {
  return convertPortionUnitWithMemory(food, nextUnit, profile, options).item;
}

export interface PortionUnitClassification {
  autoConvertible: PortionUnit[];
  manualEntry: PortionUnit[];
  restoreUnit: PortionUnit | null;
  isUnconvertibleSwitch: boolean;
}

export function classifyPortionUnits(
  food: EditableFoodItem,
  profile: NutritionProfile | null,
  options?: ConvertPortionUnitOptions
): PortionUnitClassification {
  const memory = options?.memory;
  const isUnconvertibleSwitch =
    !hasKnownPortion(food) && memory?.unknownReason === "unconvertible_switch";

  const restoreUnit = ((): PortionUnit | null => {
    if (!isUnconvertibleSwitch) return null;
    if (
      memory?.lastKnownUnit &&
      isValidUnitPortionSnapshot(
        memory.byUnit[memory.lastKnownUnit],
        memory.lastKnownUnit
      )
    ) {
      return memory.lastKnownUnit;
    }
    const original = options?.originalItem;
    if (
      original &&
      !memory?.suppressOriginalFallback &&
      originalItemFallbackSnapshot(food, original.unit, original)
    ) {
      return original.unit;
    }
    const priority: PortionUnit[] = ["ml", "g", "bowl", "cup", "piece"];
    for (const unit of priority) {
      if (isValidUnitPortionSnapshot(memory?.byUnit[unit], unit)) {
        return unit;
      }
    }
    return null;
  })();

  const autoConvertible: PortionUnit[] = [];
  const manualEntry: PortionUnit[] = [];
  const hasKnown = hasKnownPortion(food);
  const anchor = hasKnown ? resolveAnchor(food) : null;

  for (const unit of portionUnits) {
    if (hasKnown) {
      if (unit === food.unit) {
        autoConvertible.push(unit);
        continue;
      }
      const anchorUnit = anchor?.unit ?? food.unit;
      const returningToAnchor =
        unit === anchorUnit &&
        isValidPortionAnchor(food.portionAnchor) &&
        (!profile || profileSupportsAnchorUnit(profile, unit));
      const scale = returningToAnchor
        ? 1
        : profileConversionScale(profile, anchorUnit, unit);
      const scaleSource =
        anchor ??
        (food.portionMax !== null
          ? {
              portionMax: food.portionMax,
              originalPortionMax: food.originalPortionMax ?? food.portionMax,
            }
          : null);
      const canScale =
        scale !== null &&
        scaleSource !== null &&
        scaledPortionsWithinCeiling(scaleSource, scale, unit);
      const hasRemembered =
        isValidUnitPortionSnapshot(memory?.byUnit[unit], unit) ||
        (memory
          ? findConvertibleRememberedSnapshot(memory.byUnit, unit, profile) !==
            null
          : false) ||
        Boolean(
          !memory?.suppressOriginalFallback &&
          originalItemFallbackSnapshot(food, unit, options?.originalItem)
        );
      if (canScale || hasRemembered) {
        autoConvertible.push(unit);
      } else {
        manualEntry.push(unit);
      }
    } else if (isUnconvertibleSwitch && memory) {
      const canRestore =
        isValidUnitPortionSnapshot(memory.byUnit[unit], unit) ||
        findConvertibleRememberedSnapshot(memory.byUnit, unit, profile) !==
          null ||
        Boolean(
          !memory.suppressOriginalFallback &&
          originalItemFallbackSnapshot(food, unit, options?.originalItem)
        );
      if (canRestore) {
        autoConvertible.push(unit);
      } else {
        manualEntry.push(unit);
      }
    } else {
      manualEntry.push(unit);
    }
  }

  return {
    autoConvertible,
    manualEntry,
    restoreUnit,
    isUnconvertibleSwitch,
  };
}

/**
 * Shared trusted profile lookup for both UI unit classification and actual
 * unit/portion/preset conversion. Strictly respects resolver guards (never
 * falls back to raw `findByName`, which would bypass milk confirmation,
 * "other" choice, plant-milk contradiction, or composite-dish rules).
 */
export function resolveTrustedUnitProfile(
  item: EditableFoodItem,
  options: {
    provider: LocalNutritionProvider;
    mealContext?: MealPlantMilkContext;
    memory?: ItemUnitPortionMemory;
    existingMatch?: NutritionMatch | null;
  }
): { profile: NutritionProfile | null; match: NutritionMatch | null } {
  let match =
    options.existingMatch !== undefined
      ? options.existingMatch
      : (item.nutritionMatch ?? null);
  let profile = match?.includedInTotal ? (match.profile ?? null) : null;
  if (
    match?.includedInTotal &&
    profile &&
    profile.id.startsWith(`${CATALOG_PROFILE_ID_PREFIX}cfs-hk-frl-`) &&
    item.displayName.trim() &&
    hasKnownPortion(item)
  ) {
    const localFallback = options.provider.resolve(item, options.mealContext);
    if (localFallback.includedInTotal && localFallback.profile) {
      const merged = mergeCompatibleGramsPerUnit(
        profile,
        localFallback.profile
      );
      if (merged !== profile) {
        profile = merged;
        match = { ...match, profile: merged };
      }
    }
  }
  if (profile) {
    return { profile, match };
  }
  if (!item.displayName.trim()) {
    return { profile: null, match };
  }
  if (hasKnownPortion(item)) {
    const resolved = options.provider.resolve(item, options.mealContext);
    return {
      profile: resolved.includedInTotal ? (resolved.profile ?? null) : null,
      match,
    };
  }
  if (options.memory?.unknownReason === "unconvertible_switch") {
    const rememberedSnap =
      (options.memory.lastKnownUnit
        ? options.memory.byUnit[options.memory.lastKnownUnit]
        : undefined) ?? Object.values(options.memory.byUnit)[0];
    if (rememberedSnap) {
      const resolved = options.provider.resolve(
        {
          ...item,
          unit: rememberedSnap.unit,
          portionMin: rememberedSnap.portionMin,
          portionMax: rememberedSnap.portionMax,
        },
        options.mealContext
      );
      return {
        profile: resolved.includedInTotal ? (resolved.profile ?? null) : null,
        match,
      };
    }
  }
  return { profile: null, match };
}
