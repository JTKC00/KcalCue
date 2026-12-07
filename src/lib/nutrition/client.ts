import {
  effectiveFoodEstimate,
  type FoodEstimate,
  type PortionUnit,
} from "@/lib/domain/food-analysis";
import type { ResolvableFood } from "./resolver";
import {
  canonicalizeFood,
  contradictoryDairyMilkLabel,
  normalizeFoodName,
  photoGenericMilkNeedsConfirmation,
  type MealPlantMilkContext,
} from "./canonical";
import { CATALOG_PROFILE_ID_PREFIX } from "./catalog-entry";
import type { NutritionMatch } from "./types";
import { copy } from "@/content/zh-HK";
import { nutritionMatchResponseSchema } from "./response-schema";

const BARCODE_CUE_RE = /(?:^|[^0-9])\d{8,14}(?:$|[^0-9])/;

export function isExactLocalProfileMatch(
  food: Pick<FoodEstimate, "displayName" | "normalizedName">,
  match: NutritionMatch | null | undefined,
): boolean {
  if (!match?.includedInTotal || !match.profile) return false;
  const names = [
    match.profile.id,
    match.profile.displayName,
    match.profile.canonicalName,
    ...match.profile.aliases,
  ].map(normalizeFoodName);
  const display = normalizeFoodName(food.displayName);
  const normalized = normalizeFoodName(food.normalizedName);
  if (display) return names.includes(display);
  return Boolean(normalized) && names.includes(normalized);
}

function hasServerCatalogContextCue(
  food: Pick<ResolvableFood, "displayName" | "normalizedName" | "notes">,
): boolean {
  if (food.notes?.trim()) return true;
  if (BARCODE_CUE_RE.test(food.displayName) || BARCODE_CUE_RE.test(food.normalizedName)) return true;
  return false;
}

export function needsServerCatalogCheck(
  food: ResolvableFood,
  localMatch: NutritionMatch | null | undefined,
  mealContext?: MealPlantMilkContext,
): boolean {
  if (food.suspectedDuplicateMilk === true) return false;
  if (food.userMilkTypeChoice != null) return false;
  if (contradictoryDairyMilkLabel(food, mealContext)) return false;
  if (photoGenericMilkNeedsConfirmation(food, mealContext)) return false;
  if (
    localMatch?.includedInTotal &&
    (localMatch.profile?.source.provider === "usda-fdc" ||
      localMatch.profile?.id.startsWith(CATALOG_PROFILE_ID_PREFIX))
  ) {
    return false;
  }
  if (!localMatch || !localMatch.includedInTotal) return true;
  if (!isExactLocalProfileMatch(food, localMatch)) return true;
  return hasServerCatalogContextCue(food);
}

export interface NutritionResolveResponse {
  matches?: NutritionMatch[];
  provider?: string;
  error?: { code?: string };
  warnings?: Array<{ index?: number; code?: string }>;
}

function nutritionIdentityKey(
  identity: NutritionMatch["identity"],
): string {
  return [
    identity.canonicalName,
    identity.category,
    identity.preparation,
    [...identity.qualifiers].sort().join(","),
  ].join("|");
}

export function canReuseNutritionMatchForNameEdit(
  currentFood: ResolvableFood,
  nextFood: ResolvableFood,
  match: NutritionMatch | null | undefined,
): match is NutritionMatch {
  if (!match?.profile) return false;

  // An unchanged name cannot preserve a match whose density cannot express
  // the effective unit. The persisted includedInTotal flag must agree with the
  // value that calculateFoodNutrition can actually include.
  const currentEff = effectiveFoodEstimate(currentFood);
  const nextEff = effectiveFoodEstimate(nextFood);
  const supportsUnit = (unit: PortionUnit) => {
    if (match.profile!.nutrientsPerUnit?.[unit]) return true;
    const factor = match.profile!.gramsPerUnit[unit];
    return typeof factor === "number" && Number.isFinite(factor) && factor > 0;
  };
  if (!supportsUnit(currentEff.unit) || !supportsUnit(nextEff.unit)) return false;

  // Catalog matches can depend on item notes (brand/barcode) or piece count semantics
  // (e.g. 1 box of 6pc McNuggets vs 6 individual pieces). Re-resolve when those change.
  if (match.profile.id.startsWith(CATALOG_PROFILE_ID_PREFIX)) {
    if ((currentFood.notes ?? "").trim() !== (nextFood.notes ?? "").trim()) return false;
    const currentMultiPiece = currentEff.unit === "piece" && currentEff.portionMax > 1;
    const nextMultiPiece = nextEff.unit === "piece" && nextEff.portionMax > 1;
    if (currentMultiPiece !== nextMultiPiece) {
      return false;
    }
  }

  const currentIdentity = canonicalizeFood(currentFood);
  const nextIdentity = canonicalizeFood(nextFood);
  const matchIdentityKey = nutritionIdentityKey(match.identity);
  if (
    nutritionIdentityKey(currentIdentity) !== matchIdentityKey ||
    nutritionIdentityKey(nextIdentity) !== matchIdentityKey
  ) {
    return false;
  }

  return (
    normalizeFoodName(currentFood.normalizedName || currentFood.displayName) ===
    normalizeFoodName(nextFood.normalizedName || nextFood.displayName)
  );
}

export function enrichmentContextKey(mealContext?: MealPlantMilkContext): string {
  return JSON.stringify({
    mealNote: mealContext?.mealNote?.trim() || null,
    visibleEvidence: mealContext?.visibleEvidence ?? [],
    uncertaintyText: mealContext?.uncertaintyText ?? [],
  });
}

export function isUnitConversionMissingMatch(
  match: NutritionMatch | null | undefined,
): boolean {
  return Boolean(
    match && !match.includedInTotal && match.coverageReason === "UNIT_CONVERSION_MISSING",
  );
}

export function isTransientLookupFailure(
  match: NutritionMatch | null | undefined,
): boolean {
  return Boolean(
    match &&
      !match.includedInTotal &&
      match.reasons.includes(copy.nutritionLookupFailed),
  );
}

export function isFoodIdentityMissMatch(
  match: NutritionMatch | null | undefined,
): boolean {
  return Boolean(
    match &&
      !match.includedInTotal &&
      !isUnitConversionMissingMatch(match) &&
      !isTransientLookupFailure(match),
  );
}

export function serverLookupIdentityKey(
  food: Pick<
    ResolvableFood,
    | "displayName"
    | "normalizedName"
    | "identityLevel"
    | "preparationMethod"
    | "visibleIngredients"
    | "notes"
    | "uncertaintyReasons"
    | "entrySource"
    | "userMilkTypeChoice"
    | "otherMilkNotice"
  >,
  mealContext?: MealPlantMilkContext,
): string {
  return JSON.stringify({
    displayName: food.displayName.trim(),
    normalizedName: food.normalizedName.trim(),
    identityLevel: food.identityLevel,
    preparationMethod: food.preparationMethod?.trim() || null,
    visibleIngredients: food.visibleIngredients ?? [],
    notes: food.notes?.trim() || null,
    uncertaintyReasons: food.uncertaintyReasons,
    entrySource: food.entrySource ?? null,
    userMilkTypeChoice: food.userMilkTypeChoice ?? null,
    otherMilkNotice: food.otherMilkNotice?.trim() || null,
    context: enrichmentContextKey(mealContext),
  });
}

export function serverLookupRequestKey(
  food: ResolvableFood,
  mealContext?: MealPlantMilkContext,
): string {
  const effective = effectiveFoodEstimate(food);
  return JSON.stringify([
    serverLookupIdentityKey(food, mealContext),
    effective.unit,
    effective.unit === "piece" && effective.portionMax > 1,
  ]);
}

/**
 * Once a clean server lookup in `g` has checked all catalog tiers and live USDA
 * and returned a food-identity miss (not `UNIT_CONVERSION_MISSING` and not a
 * transient failure), switching to non-gram units (`ml`, `bowl`, `cup`) cannot
 * discover a new food identity when local matching is also unresolved.
 */
export function canReuseFoodIdentityMissAcrossUnits(
  provenMissUnit: PortionUnit,
  nextFood: ResolvableFood,
  nextLocalMatch: NutritionMatch | null | undefined,
): boolean {
  if (provenMissUnit !== "g") return false;
  const nextUnit = effectiveFoodEstimate(nextFood).unit;
  if (nextUnit === "g" || nextUnit === "piece") return false;
  return Boolean(
    !nextLocalMatch?.includedInTotal && !isUnitConversionMissingMatch(nextLocalMatch),
  );
}

export interface EnrichUnresolvedOptions {
  onStatus?: (succeeded: boolean) => void;
  onResolvedItems?: (
    entries: Array<{ index: number; match: NutritionMatch; clean: boolean }>,
  ) => void;
}

export async function enrichUnresolvedMatches(
  foods: ResolvableFood[],
  localMatches: NutritionMatch[],
  signal?: AbortSignal,
  mealContext?: MealPlantMilkContext,
  options?: EnrichUnresolvedOptions,
): Promise<NutritionMatch[]> {
  const unresolvedIndexes = localMatches
    .map((match, index) => (
      foods[index] && needsServerCatalogCheck(foods[index], match, mealContext)
        ? index
        : -1
    ))
    .filter((index) => index >= 0);

  if (unresolvedIndexes.length === 0) {
    options?.onStatus?.(true);
    return localMatches;
  }

  const failedMatch = (match: NutritionMatch): NutritionMatch => signal?.aborted || match.includedInTotal
    ? match
    : {
      ...match,
      reasons: [copy.nutritionLookupFailed, ...match.reasons.filter(reason => reason !== copy.nutritionLookupFailed)],
    };
  const failedLookup = () => {
    options?.onStatus?.(false);
    return localMatches.map((match, index) =>
      unresolvedIndexes.includes(index) ? failedMatch(match) : match,
    );
  };

  try {
    const { authorizedFetch } = await import("@/lib/firebase/client");
    const response = await authorizedFetch("/api/nutrition/resolve", {
      signal,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...(mealContext ? { mealContext } : {}),
        foods: unresolvedIndexes.map((index) => {
          const food = foods[index];
          const effective = effectiveFoodEstimate(food);
          return {
            displayName: food.displayName,
            normalizedName: food.normalizedName,
            identityLevel: food.identityLevel,
            portionMin: effective.portionMin,
            portionMax: effective.portionMax,
            unit: effective.unit,
            recognitionConfidence: food.recognitionConfidence,
            portionConfidence: food.portionConfidence,
            uncertaintyReasons: food.uncertaintyReasons,
            preparationMethod: food.preparationMethod,
            visibleIngredients: food.visibleIngredients,
            notes: food.notes,
            ...(food.entrySource ? { entrySource: food.entrySource } : {}),
            ...(food.userMilkTypeChoice ? { userMilkTypeChoice: food.userMilkTypeChoice } : {}),
            ...(food.otherMilkNotice ? { otherMilkNotice: food.otherMilkNotice } : {}),
          };
        }),
      }),
    });

    if (!response.ok) return failedLookup();
    const payload = (await response.json()) as NutritionResolveResponse;
    if (!Array.isArray(payload.matches)) return failedLookup();

    const next = [...localMatches];
    const warningIndexes = new Set(Array.isArray(payload.warnings)
      ? payload.warnings.map(warning => warning?.index)
      : []);
    let allValid = warningIndexes.size === 0;
    const resolvedItems: Array<{ index: number; match: NutritionMatch; clean: boolean }> = [];
    unresolvedIndexes.forEach((index, offset) => {
      const parsed = nutritionMatchResponseSchema.safeParse(payload.matches?.[offset]);
      if (!parsed.success) {
        allValid = false;
        next[index] = failedMatch(localMatches[index]);
        resolvedItems.push({ index, match: next[index], clean: false });
        return;
      }
      const match = parsed.data;
      const hasWarning = warningIndexes.has(offset);
      if (match.includedInTotal) {
        next[index] = match;
      } else if (!localMatches[index].includedInTotal && hasWarning) {
        next[index] = failedMatch(localMatches[index]);
      } else if (
        !localMatches[index].includedInTotal &&
        (match.coverageReason === "UNIT_CONVERSION_MISSING" || match.coverageReason === "AMBIGUOUS_MATCH")
      ) {
        next[index] = match;
      }
      resolvedItems.push({ index, match: next[index], clean: !hasWarning });
    });
    if (!signal?.aborted) {
      options?.onResolvedItems?.(resolvedItems);
    }
    options?.onStatus?.(!signal?.aborted && allValid);
    return next;
  } catch {
    return failedLookup();
  }
}

export async function resolveNutritionMatchWithFallback(
  food: ResolvableFood,
  localMatch: NutritionMatch,
  signal?: AbortSignal,
  mealContext?: MealPlantMilkContext,
  options?: EnrichUnresolvedOptions,
): Promise<NutritionMatch> {
  const [match] = await enrichUnresolvedMatches([food], [localMatch], signal, mealContext, options);
  return match ?? localMatch;
}
