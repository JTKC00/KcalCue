import { describe, expect, it } from "vitest";

import { APPENDIX_A_DISHES } from "./coverage-benchmark";
import { resolveCuratedDishIdentity } from "./canonical";
import { localNutritionProfiles } from "./local-data";
import { LocalNutritionProvider } from "./local-provider";
import { calculateRecipe, densityRange } from "./recipe-calculator";
import { calculateFoodNutrition } from "./calculation";
import {
  compiledDishTemplates,
  PILOT_FAMILY_IDS,
  templateNutritionProfiles,
  templateRangeNeedsFollowUp,
} from "./recipe-templates";
import { nutritionMatchResponseSchema } from "./response-schema";
import type { FoodEstimate } from "@/lib/domain/food-analysis";

const PRESERVED_CALORIES: Record<string, { min: number; max: number }> = {
  "siu-mei-rice": { min: 170, max: 210 },
  "noodle-soup": { min: 70, max: 160 },
  congee: { min: 40, max: 110 },
  "claypot-rice": { min: 170, max: 340 },
  "milk-tea": { min: 45, max: 100 },
  "rice-noodle-roll": { min: 110, max: 190 },
};

function food(displayName: string): FoodEstimate {
  return {
    displayName,
    normalizedName: displayName,
    identityLevel: "dish",
    portionMin: 100,
    portionMax: 100,
    unit: "g",
    recognitionConfidence: 0.9,
    portionConfidence: 0.8,
    uncertaintyReasons: [],
  };
}

describe("recipe templates", () => {
  it("selects the five families with the most benchmark dishes", () => {
    const counts = new Map<string, number>();
    for (const name of APPENDIX_A_DISHES) {
      const resolved = resolveCuratedDishIdentity({
        displayName: name,
        normalizedName: name,
      });
      expect(resolved.status, name).toBe("matched");
      if (resolved.status !== "matched") continue;
      counts.set(
        resolved.identity.familyId,
        (counts.get(resolved.identity.familyId) ?? 0) + 1
      );
    }
    expect(counts.get("rice-plate")).toBe(16);
    expect(counts.get("cha-chaan-teng-noodles")).toBe(7);
    expect(counts.get("dim-sum")).toBe(7);
    expect(counts.get("cha-chaan-teng-breakfast")).toBe(3);
    expect(counts.get("stir-fried-rice-noodles")).toBe(2);
    const selected = new Set<string>(PILOT_FAMILY_IDS);
    for (const [familyId, count] of counts) {
      if (count > 2) expect(selected.has(familyId), familyId).toBe(true);
    }
    expect(selected.has("siu-mei-rice")).toBe(false);
    expect(selected.has("congee")).toBe(false);
    expect(selected.has("wonton-noodle-soup")).toBe(true);
  });

  it("keeps component weights inside the dish total and records a source id per value", () => {
    expect(compiledDishTemplates.length).toBeGreaterThan(30);
    for (const template of compiledDishTemplates) {
      expect(template.calculation.feasible, template.dishId).toBe(true);
      const minWeight = template.components.reduce(
        (total, component) => total + component.gramsAtCalorieMin,
        0
      );
      const maxWeight = template.components.reduce(
        (total, component) => total + component.gramsAtCalorieMax,
        0
      );
      expect(minWeight, template.dishId).toBeCloseTo(
        template.calculation.feasibleGrams.min,
        2
      );
      expect(maxWeight, template.dishId).toBeCloseTo(
        template.calculation.feasibleGrams.max,
        2
      );
      for (const component of template.components) {
        expect(component.gramsAtCalorieMin).toBeGreaterThanOrEqual(
          component.grams.min - 0.001
        );
        expect(component.gramsAtCalorieMin).toBeLessThanOrEqual(
          component.grams.max + 0.001
        );
        expect(component.gramsAtCalorieMax).toBeGreaterThanOrEqual(
          component.grams.min - 0.001
        );
        expect(component.gramsAtCalorieMax).toBeLessThanOrEqual(
          component.grams.max + 0.001
        );
        expect(component.sourceIds.length).toBeGreaterThan(0);
        expect(
          component.sourceIds.every((sourceId) => sourceId.startsWith("fdc:"))
        ).toBe(true);
        expect(component.licence).toBe("CC0-1.0");
      }
      expect(template.rangeRatio).toBeGreaterThan(1);
      if (template.rangeRatio > 3) expect(template.complete).toBe(false);
      if (template.rangeRatio > 2.5) expect(template.needsFollowUp).toBe(true);
      if (template.complete) {
        expect(template.profile?.composite).toBe(true);
        expect(template.profile?.canonicalName).toBe(template.dishId);
        expect(template.profile?.nutrientsPer100g.calories).toEqual(
          template.calculation.per100g.calories
        );
      }
    }
    expect(
      compiledDishTemplates.some(
        (template) => template.needsFollowUp && template.complete
      )
    ).toBe(true);
  });

  it("does not mark a template complete when the calorie ratio exceeds 3", () => {
    const wide = calculateRecipe({
      servingGrams: { min: 100, max: 400 },
      components: [
        {
          grams: { min: 20, max: 300 },
          nutrientsPer100g: densityRange(
            { calories: 40, protein: 1, carbs: 8, fat: 0.2 },
            { calories: 500, protein: 20, carbs: 40, fat: 30 }
          ),
        },
        {
          grams: { min: 10, max: 80 },
          nutrientsPer100g: densityRange({
            calories: 20,
            protein: 1,
            carbs: 3,
            fat: 0.1,
          }),
        },
      ],
    });
    expect(wide.rangeRatio).toBeGreaterThan(3);
    expect(wide.complete).toBe(false);
    expect(wide.needsFollowUp).toBe(true);

    const followUp = calculateRecipe({
      servingGrams: { min: 160, max: 210 },
      components: [
        {
          grams: { min: 90, max: 130 },
          nutrientsPer100g: densityRange({
            calories: 110,
            protein: 3,
            carbs: 20,
            fat: 1,
          }),
        },
        {
          grams: { min: 40, max: 90 },
          nutrientsPer100g: densityRange(
            { calories: 70, protein: 8, carbs: 2, fat: 4 },
            { calories: 350, protein: 14, carbs: 4, fat: 24 }
          ),
        },
      ],
    });
    expect(followUp.rangeRatio).toBeGreaterThan(2.5);
    expect(followUp.rangeRatio).toBeLessThanOrEqual(3);
    expect(followUp.complete).toBe(true);
    expect(followUp.needsFollowUp).toBe(true);
  });

  it("lets the total-weight cap cut the unconstrained calorie maximum", () => {
    const components = [
      {
        grams: { min: 100, max: 200 },
        nutrientsPer100g: densityRange({
          calories: 100,
          protein: 2,
          carbs: 22,
          fat: 0.3,
        }),
      },
      {
        grams: { min: 20, max: 80 },
        nutrientsPer100g: densityRange({
          calories: 400,
          protein: 20,
          carbs: 0,
          fat: 30,
        }),
      },
    ];
    const loose = calculateRecipe({
      servingGrams: { min: 120, max: 280 },
      components,
    });
    const tight = calculateRecipe({
      servingGrams: { min: 150, max: 200 },
      components,
    });
    expect(tight.servingCalories.max).toBeLessThan(loose.servingCalories.max);
    expect(tight.feasibleGrams.max).toBeLessThanOrEqual(200);
  });

  it("resolves pilot dishes only as composite template profiles", () => {
    const provider = new LocalNutritionProvider();
    for (const template of compiledDishTemplates.filter(
      (item) => item.complete
    )) {
      const match = provider.resolve(food(template.displayName));
      expect(match.includedInTotal, template.dishId).toBe(true);
      expect(match.profile?.id, template.dishId).toBe(
        `template:${template.dishId}`
      );
      expect(match.profile?.composite, template.dishId).toBe(true);
      expect(match.profile?.id, template.dishId).not.toBe("white-rice-cooked");
      expect(match.profile?.id, template.dishId).not.toBe("pork-cooked");
      expect(match.identity.canonicalName, template.dishId).toBe(
        template.dishId
      );
      expect(
        nutritionMatchResponseSchema.safeParse(match).success,
        template.dishId
      ).toBe(true);
    }
    expect(templateNutritionProfiles).toHaveLength(
      compiledDishTemplates.filter((template) => template.complete).length
    );
  });

  it("does not change totals for profiles that predate the templates", () => {
    for (const [id, calories] of Object.entries(PRESERVED_CALORIES)) {
      const profile = localNutritionProfiles.find((item) => item.id === id);
      expect(profile?.nutrientsPer100g.calories, id).toEqual(calories);
      expect(profile?.id.startsWith("template:")).toBe(false);
    }
    const wonton = new LocalNutritionProvider().resolve(food("鮮蝦雲吞麵"));
    expect(wonton.profile?.id).toBe("template:shrimp-wonton-noodle-soup");
    expect(wonton.profile?.composite).toBe(true);
    const genericSoup = new LocalNutritionProvider().resolve(food("湯麵"));
    expect(genericSoup.profile?.id).toBe("noodle-soup");
    expect(genericSoup.profile?.nutrientsPer100g.calories).toEqual({
      min: 70,
      max: 160,
    });
  });

  it("keeps cart noodles complete and flagged for follow-up", () => {
    const template = compiledDishTemplates.find(
      (item) => item.dishId === "cart-noodles"
    );
    expect(template?.rangeRatio).toBeGreaterThan(2.5);
    expect(template?.rangeRatio).toBeLessThanOrEqual(3);
    expect(template?.needsFollowUp).toBe(true);
    expect(template?.complete).toBe(true);
    const provider = new LocalNutritionProvider();
    const atDefault = food("車仔麵");
    atDefault.portionMax = 150;
    const match = provider.resolve(atDefault);
    expect(match.profile?.id).toBe("template:cart-noodles");
    expect(match.includedInTotal).toBe(true);
    expect(templateRangeNeedsFollowUp(match.profile)).toBe(true);
    const shown = calculateFoodNutrition(atDefault, match).ranges?.calories;
    expect(shown).toBeTruthy();
    if (!shown) return;
    expect(shown.max / shown.min).toBeGreaterThan(3);
    const at100 = calculateFoodNutrition(
      { ...atDefault, portionMin: 100, portionMax: 100 },
      match
    ).ranges?.calories;
    expect(at100).toBeTruthy();
    if (!at100) return;
    expect(at100.max / at100.min).toBeGreaterThan(2.5);
    expect(at100.max / at100.min).toBeLessThanOrEqual(3);
  });

  it("caps char siu rice below the old 320 kcal ceiling", () => {
    const plate = compiledDishTemplates.find(
      (item) => item.dishId === "char-siu-rice-plate"
    );
    const crispy = compiledDishTemplates.find(
      (item) => item.dishId === "crispy-roast-pork-rice"
    );
    const profile = localNutritionProfiles.find(
      (item) => item.id === "siu-mei-rice"
    );
    expect(plate?.calculation.per100g.calories.max).toBeLessThan(210);
    expect(crispy?.calculation.per100g.calories.max).toBeLessThan(210);
    expect(profile?.nutrientsPer100g.calories).toEqual({ min: 170, max: 210 });
    const provider = new LocalNutritionProvider();
    const portion = { ...food("叉燒飯"), portionMin: 100, portionMax: 150 };
    const ranges = calculateFoodNutrition(portion, provider.resolve(portion))
      .ranges?.calories;
    expect(ranges?.min).toBe(170);
    expect(ranges?.max).toBe(315);
    expect(ranges?.max).toBeLessThan(480);
  });

  it("provides a complete USDA-backed gram recipe template for 滑蛋牛肉飯 without an unsupported bowl conversion", () => {
    const compiled = compiledDishTemplates.find(
      (item) => item.dishId === "scrambled-egg-beef-rice"
    );
    expect(compiled).toBeTruthy();
    expect(compiled?.complete).toBe(true);
    expect(compiled?.needsFollowUp).toBe(false);
    expect(compiled?.profile?.gramsPerUnit).toEqual({ g: 1 });
    expect(compiled?.profile?.nutrientsPerUnit).toBeUndefined();
    expect(compiled?.calculation.per100g.calories.min).toBeGreaterThanOrEqual(
      140
    );
    expect(compiled?.calculation.per100g.calories.max).toBeLessThanOrEqual(220);

    const provider = new LocalNutritionProvider();
    const plate = {
      ...food("滑蛋牛肉飯"),
      portionMin: 500,
      portionMax: 750,
      unit: "g" as const,
    };
    const match = provider.resolve(plate);
    expect(match.profile?.id).toBe("template:scrambled-egg-beef-rice");
    expect(match.includedInTotal).toBe(true);
    const gramsCalories = calculateFoodNutrition(plate, match).ranges?.calories;
    expect(gramsCalories?.min).toBeGreaterThan(700);
    expect(gramsCalories?.max).toBeLessThan(1600);

    // Without verified bowl weight evidence, switching to bowl must fail closed instead of assuming 450 g.
    const bowlPortion = {
      ...plate,
      portionMin: 1,
      portionMax: 1,
      unit: "bowl" as const,
    };
    const bowlCalc = calculateFoodNutrition(bowlPortion, match);
    expect(bowlCalc.includedInTotal).toBe(false);
    expect(bowlCalc.ranges).toBeNull();
    expect(bowlCalc.unavailableReason).toBeTruthy();
  });
});
