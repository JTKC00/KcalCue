import { describe, expect, it } from "vitest";

import { mealInputSchema } from "@/lib/meals/types";
import {
  collectUncertaintyReasons,
  confidenceLevel,
  foodConfidence,
  mealConfidence,
} from "./confidence";
import {
  applyPortionPreset,
  classifyPortionUnits,
  convertPortionUnit,
  convertPortionUnitWithMemory,
  createEditableFoodItems,
  markUserClearedPortionMemory,
  reconcileUnitMemoryWithProfile,
} from "./editable-meal";
import {
  foodAnalysisJsonSchema,
  foodEstimateSchema,
  foodIdentityLevels,
  observedFoodSchema,
  validateFoodAnalysis,
  type FoodAnalysis,
  type FoodEstimate,
} from "./food-analysis";

function makeFood(overrides: Partial<FoodEstimate> = {}): FoodEstimate {
  return {
    displayName: "白飯",
    normalizedName: "cooked white rice",
    identityLevel: "ingredient",
    portionMin: 100,
    portionMax: 150,
    unit: "g",
    recognitionConfidence: 0.9,
    portionConfidence: 0.7,
    uncertaintyReasons: ["份量只能從相片估算。"],
    ...overrides,
  };
}

function makeAnalysis(overrides: Partial<FoodAnalysis> = {}): FoodAnalysis {
  return {
    analysisStatus: "success",
    foods: [makeFood()],
    uncertaintyReasons: ["相片光線較暗。"],
    visibleEvidence: ["可見一碗白飯。"],
    estimatedInformation: ["重量是視覺估算。"],
    unknownInformation: ["實際重量不明。"],
    ...overrides,
  };
}

describe("confidence mapping", () => {
  it.each([
    [1, "high"],
    [0.8, "high"],
    [0.799, "medium"],
    [0.55, "medium"],
    [0.549, "low"],
    [0, "low"],
  ] as const)("maps score %s to %s", (score, expected) => {
    expect(confidenceLevel(score)).toBe(expected);
  });

  it("uses the weaker recognition or portion score for a food and meal", () => {
    const confidentFood = makeFood({
      recognitionConfidence: 0.95,
      portionConfidence: 0.82,
    });
    const uncertainFood = makeFood({
      displayName: "醬汁",
      normalizedName: "savory sauce",
      recognitionConfidence: 0.68,
      portionConfidence: 0.48,
    });

    expect(foodConfidence(confidentFood)).toBe("high");
    expect(foodConfidence(uncertainFood)).toBe("low");
    expect(mealConfidence([confidentFood, uncertainFood])).toBe("low");
    expect(mealConfidence([])).toBe("low");
  });
});

describe("uncertainty handling", () => {
  it("collects reasons from every level and removes blank or duplicate text", () => {
    const analysis = makeAnalysis({
      uncertaintyReasons: ["相片光線較暗。", "共同原因"],
      unknownInformation: [" 共同原因 ", "實際重量不明。"],
      foods: [
        makeFood({
          uncertaintyReasons: ["份量只能從相片估算。", "相片光線較暗。"],
        }),
      ],
    });

    expect(collectUncertaintyReasons(analysis)).toEqual([
      "相片光線較暗。",
      "共同原因",
      "實際重量不明。",
      "份量只能從相片估算。",
    ]);
  });

  it("supplies a truthful fallback when the structured result has no reasons", () => {
    const analysis = makeAnalysis({
      uncertaintyReasons: [],
      unknownInformation: [],
      foods: [makeFood({ uncertaintyReasons: [] })],
    });

    expect(collectUncertaintyReasons(analysis)).toEqual([
      "相片無法提供食物的實際重量及完整烹調資料。",
    ]);
  });
});

describe("portion adjustment", () => {
  it("preserves the original estimate and applies presets from that baseline", () => {
    const [editable] = createEditableFoodItems([
      makeFood({
        normalizedName: "grilled chicken thigh",
        portionMin: 141,
        portionMax: 179,
      }),
    ]);

    expect(editable).toMatchObject({
      id: "0-grilled-chicken-thigh",
      originalPortionMin: 141,
      originalPortionMax: 179,
    });

    const smaller = applyPortionPreset(editable, "small");
    const largerAfterSmall = applyPortionPreset(smaller, "large");

    expect(smaller).toMatchObject({ portionMin: 106, portionMax: 134 });
    expect(largerAfterSmall).toMatchObject({
      portionMin: 176,
      portionMax: 224,
    });
    expect(largerAfterSmall.originalPortionMin).toBe(141);
    expect(largerAfterSmall.originalPortionMax).toBe(179);
  });

  it("uses hundredth-unit precision for countable portions so ±25% presets stay exact", () => {
    const [piece] = createEditableFoodItems([
      makeFood({ portionMin: 1.25, portionMax: 1.75, unit: "piece" }),
    ]);

    expect(applyPortionPreset(piece, "large")).toMatchObject({
      portionMin: 1.56,
      portionMax: 2.19,
    });

    const [bowl] = createEditableFoodItems([
      makeFood({ portionMin: 0.8, portionMax: 1, unit: "bowl" }),
    ]);

    expect(applyPortionPreset(bowl, "small")).toMatchObject({
      portionMin: 0.6,
      portionMax: 0.75,
    });
    expect(applyPortionPreset(bowl, "large")).toMatchObject({
      portionMin: 1,
      portionMax: 1.25,
    });
  });

  it("converts editable portions through a nutrition profile", () => {
    const [editable] = createEditableFoodItems([
      makeFood({ portionMin: 100, portionMax: 200, unit: "g" }),
    ]);
    const converted = convertPortionUnit(editable, "bowl", {
      id: "rice",
      displayName: "白飯",
      canonicalName: "rice",
      category: "rice",
      preparations: ["cooked"],
      aliases: [],
      composite: false,
      nutrientsPer100g: {
        calories: { min: 130, max: 130 },
        protein: { min: 2.7, max: 2.7 },
        carbs: { min: 28, max: 28 },
        fat: { min: 0.3, max: 0.3 },
      },
      gramsPerUnit: { g: 1, bowl: 200 },
      source: {
        provider: "demo",
        sourceName: "test fixture",
        attribution: "test",
      },
      dataNotice: "test fixture",
      densityBasis: "test",
    });

    expect(converted).toMatchObject({
      unit: "bowl",
      portionMin: 0.5,
      portionMax: 1,
      originalPortionMin: 0.5,
      originalPortionMax: 1,
    });
  });

  it("uses unknown portion on first unconvertible switch and restores exact values on round-trip without creating fake anchors", () => {
    const chicken = createEditableFoodItems([
      makeFood({
        displayName: "薑蔥白切雞",
        normalizedName: "poached chicken",
        portionMin: 300,
        portionMax: 500,
        unit: "g",
      }),
    ])[0]!;
    const sauce = createEditableFoodItems([
      makeFood({
        displayName: "豉油薑片蘸醬",
        normalizedName: "soy dipping sauce",
        portionMin: 20,
        portionMax: 50,
        unit: "ml",
      }),
    ])[0]!;
    const garnish = createEditableFoodItems([
      makeFood({
        displayName: "辣椒蔥花配料",
        normalizedName: "chili scallion garnish",
        portionMin: 15,
        portionMax: 40,
        unit: "g",
      }),
    ])[0]!;

    const chickenBowl = convertPortionUnitWithMemory(chicken, "bowl", null);
    expect(chickenBowl.item).toMatchObject({
      unit: "bowl",
      portionMin: null,
      portionMax: null,
      originalPortionMin: null,
      originalPortionMax: null,
    });
    expect(chickenBowl.item.portionAnchor).toBeUndefined();
    expect(chickenBowl.memory?.unknownReason).toBe("unconvertible_switch");

    const chickenBack = convertPortionUnitWithMemory(
      chickenBowl.item,
      "g",
      null,
      {
        memory: chickenBowl.memory,
      }
    );
    expect(chickenBack.item).toMatchObject({
      unit: "g",
      portionMin: 300,
      portionMax: 500,
      originalPortionMin: 300,
      originalPortionMax: 500,
    });
    expect(chickenBack.item.portionAnchor).toBeUndefined();

    const sauceBowl = convertPortionUnitWithMemory(sauce, "bowl", null);
    expect(sauceBowl.item.portionMin).toBeNull();
    const sauceBack = convertPortionUnitWithMemory(sauceBowl.item, "ml", null, {
      memory: sauceBowl.memory,
    });
    expect(sauceBack.item).toMatchObject({
      unit: "ml",
      portionMin: 20,
      portionMax: 50,
      originalPortionMin: 20,
      originalPortionMax: 50,
    });

    const garnishBowl = convertPortionUnitWithMemory(garnish, "bowl", null);
    expect(garnishBowl.item.portionMin).toBeNull();
    const garnishBack = convertPortionUnitWithMemory(
      garnishBowl.item,
      "g",
      null,
      {
        memory: garnishBowl.memory,
      }
    );
    expect(garnishBack.item).toMatchObject({
      unit: "g",
      portionMin: 15,
      portionMax: 40,
      originalPortionMin: 15,
      originalPortionMax: 40,
    });
  });

  it("preserves exact rice baseline across multi-hop convertible and unconvertible unit switches", () => {
    const riceProfile = {
      id: "white-rice-cooked",
      displayName: "白飯",
      canonicalName: "rice",
      category: "rice" as const,
      preparations: ["cooked" as const],
      aliases: ["白飯"],
      composite: false,
      nutrientsPer100g: {
        calories: { min: 130, max: 130 },
        protein: { min: 2.7, max: 2.7 },
        carbs: { min: 28.2, max: 28.2 },
        fat: { min: 0.3, max: 0.3 },
      },
      gramsPerUnit: { g: 1, bowl: 200, cup: 186 },
      source: {
        provider: "demo" as const,
        sourceName: "test",
        attribution: "test",
      },
      dataNotice: "test",
      densityBasis: "test",
    };
    const [rice] = createEditableFoodItems([
      makeFood({ portionMin: 280, portionMax: 420, unit: "g" }),
    ]);

    const toBowl = convertPortionUnitWithMemory(rice, "bowl", riceProfile);
    expect(toBowl.item).toMatchObject({
      unit: "bowl",
      portionMin: 1.4,
      portionMax: 2.1,
    });

    const toPiece = convertPortionUnitWithMemory(
      toBowl.item,
      "piece",
      riceProfile,
      {
        memory: toBowl.memory,
      }
    );
    expect(toPiece.item).toMatchObject({
      unit: "piece",
      portionMin: null,
      portionMax: null,
    });

    const backToGram = convertPortionUnitWithMemory(
      toPiece.item,
      "g",
      riceProfile,
      {
        memory: toPiece.memory,
      }
    );
    expect(backToGram.item).toMatchObject({
      unit: "g",
      portionMin: 280,
      portionMax: 420,
      originalPortionMin: 280,
      originalPortionMax: 420,
    });

    // Multi-hop piece -> cup converts cleanly from remembered 280-420g without drift
    const toCup = convertPortionUnitWithMemory(
      toPiece.item,
      "cup",
      riceProfile,
      {
        memory: toPiece.memory,
      }
    );
    expect(toCup.item.unit).toBe("cup");
    expect(toCup.item.portionAnchor).toMatchObject({
      unit: "g",
      portionMin: 280,
      portionMax: 420,
    });
  });

  it("preserves preset baseline across unconvertible round-trips and never resurrects user-cleared portions", () => {
    const [chicken] = createEditableFoodItems([
      makeFood({
        displayName: "薑蔥白切雞",
        normalizedName: "poached chicken",
        portionMin: 300,
        portionMax: 500,
        unit: "g",
      }),
    ]);

    const smaller = applyPortionPreset(chicken, "small");
    const toBowl = convertPortionUnitWithMemory(smaller, "bowl", null);
    const backToGram = convertPortionUnitWithMemory(toBowl.item, "g", null, {
      memory: toBowl.memory,
      originalItem: chicken,
    });
    expect(backToGram.item).toMatchObject({
      portionMin: 225,
      portionMax: 375,
      originalPortionMin: 300,
      originalPortionMax: 500,
    });
    expect(applyPortionPreset(backToGram.item, "regular")).toMatchObject({
      portionMin: 300,
      portionMax: 500,
    });

    // User explicitly clears portion -> switching units must never resurrect originalItem
    const clearedItem = {
      ...chicken,
      portionMin: null,
      portionMax: null,
      originalPortionMin: null,
      originalPortionMax: null,
    };
    const clearedMemory = markUserClearedPortionMemory();
    const clearedBowl = convertPortionUnitWithMemory(
      clearedItem,
      "bowl",
      null,
      {
        memory: clearedMemory,
        originalItem: chicken,
      }
    );
    expect(clearedBowl.item.portionMin).toBeNull();
    const clearedBack = convertPortionUnitWithMemory(
      clearedBowl.item,
      "g",
      null,
      {
        memory: clearedBowl.memory,
        originalItem: chicken,
      }
    );
    expect(clearedBack.item.portionMin).toBeNull();
    expect(clearedBack.item.portionMax).toBeNull();
  });

  it("invalidates stale cross-unit snapshots when nutrition profile gram weights change", () => {
    const oldProfile = {
      id: "rice-old",
      displayName: "白飯",
      canonicalName: "rice",
      category: "rice" as const,
      preparations: ["cooked" as const],
      aliases: [],
      composite: false,
      nutrientsPer100g: {
        calories: { min: 130, max: 130 },
        protein: { min: 2.7, max: 2.7 },
        carbs: { min: 28, max: 28 },
        fat: { min: 0.3, max: 0.3 },
      },
      gramsPerUnit: { g: 1, bowl: 200 },
      source: {
        provider: "demo" as const,
        sourceName: "old",
        attribution: "test",
      },
      dataNotice: "test",
      densityBasis: "test",
    };
    const newProfile = {
      ...oldProfile,
      id: "rice-new",
      gramsPerUnit: { g: 1, bowl: 250 },
    };
    const [rice] = createEditableFoodItems([
      makeFood({ portionMin: 200, portionMax: 400, unit: "g" }),
    ]);
    const bowl = convertPortionUnitWithMemory(rice, "bowl", oldProfile);
    const piece = convertPortionUnitWithMemory(bowl.item, "piece", oldProfile, {
      memory: bowl.memory,
    });
    const reconciled = reconcileUnitMemoryWithProfile(
      piece.memory,
      "piece",
      false,
      newProfile
    );
    // Stale bowl snapshot (scaled at 200g/bowl) is dropped while clean g snapshot (200-400g) survives
    expect(reconciled?.byUnit.bowl).toBeUndefined();
    expect(reconciled?.byUnit.g).toMatchObject({
      portionMin: 200,
      portionMax: 400,
    });
  });

  it("clamps large preset scaling to 5000 for same-unit and cross-unit anchors while keeping mealInputSchema valid", () => {
    const makeMealPayload = (item: ReturnType<typeof applyPortionPreset>) => ({
      id: "11111111-1111-4111-8111-111111111111",
      mutationId: "22222222-2222-4222-8222-222222222222",
      version: 0,
      date: "2026-12-16",
      time: "12:30",
      timezone: "Asia/Hong_Kong",
      mealType: "lunch" as const,
      mode: "manual" as const,
      analysis: null,
      items: [item],
      photoPath: null,
    });

    // Same-unit preset near 5000 ceiling
    const [largeGram] = createEditableFoodItems([
      makeFood({ portionMin: 4000, portionMax: 4500, unit: "g" }),
    ]);
    const clampedSameUnit = applyPortionPreset(largeGram, "large");
    expect(clampedSameUnit).toMatchObject({
      unit: "g",
      portionMin: 5000,
      portionMax: 5000,
      originalPortionMin: 4000,
      originalPortionMax: 4500,
    });
    expect(clampedSameUnit.portionAnchor).toBeUndefined();
    expect(
      mealInputSchema.safeParse(makeMealPayload(clampedSameUnit)).success
    ).toBe(true);
    expect(applyPortionPreset(clampedSameUnit, "regular")).toMatchObject({
      portionMin: 4000,
      portionMax: 4500,
    });

    // Cross-unit anchor preset (bowl anchor displayed in g at 200 g/bowl)
    const riceProfile = {
      id: "white-rice-cooked",
      displayName: "白飯",
      canonicalName: "rice",
      category: "rice" as const,
      preparations: ["cooked" as const],
      aliases: ["白飯"],
      composite: false,
      nutrientsPer100g: {
        calories: { min: 130, max: 130 },
        protein: { min: 2.7, max: 2.7 },
        carbs: { min: 28.2, max: 28.2 },
        fat: { min: 0.3, max: 0.3 },
      },
      gramsPerUnit: { g: 1, bowl: 200, cup: 300 },
      source: {
        provider: "demo" as const,
        sourceName: "test",
        attribution: "test",
      },
      dataNotice: "test",
      densityBasis: "test",
    };

    const [largeBowl] = createEditableFoodItems([
      makeFood({ portionMin: 20, portionMax: 24, unit: "bowl" }),
    ]);
    const bowlInGrams = convertPortionUnit(largeBowl, "g", riceProfile);
    expect(bowlInGrams).toMatchObject({
      unit: "g",
      portionMin: 4000,
      portionMax: 4800,
      portionAnchor: {
        unit: "bowl",
        portionMin: 20,
        portionMax: 24,
      },
    });

    const clampedCrossUnit = applyPortionPreset(
      bowlInGrams,
      "large",
      riceProfile
    );
    expect(clampedCrossUnit).toMatchObject({
      unit: "g",
      portionMin: 5000,
      portionMax: 5000,
      originalPortionMin: 4000,
      originalPortionMax: 4800,
      portionAnchor: {
        unit: "bowl",
        portionMin: 25,
        portionMax: 25,
        originalPortionMin: 20,
        originalPortionMax: 24,
        unitScale: 200,
      },
    });
    expect(
      mealInputSchema.safeParse(makeMealPayload(clampedCrossUnit)).success
    ).toBe(true);
    expect(
      applyPortionPreset(clampedCrossUnit, "regular", riceProfile)
    ).toMatchObject({
      unit: "g",
      portionMin: 4000,
      portionMax: 4800,
      portionAnchor: {
        unit: "bowl",
        portionMin: 20,
        portionMax: 24,
      },
    });

    // Cross-unit anchor with non-terminating division (5000 / 300)
    const [largeCup] = createEditableFoodItems([
      makeFood({ portionMin: 13, portionMax: 15, unit: "cup" }),
    ]);
    const cupInGrams = convertPortionUnit(largeCup, "g", riceProfile);
    const clampedCup = applyPortionPreset(cupInGrams, "large", riceProfile);
    expect(clampedCup.portionMin).toBeLessThanOrEqual(5000);
    expect(clampedCup.portionMax).toBe(5000);
    expect(mealInputSchema.safeParse(makeMealPayload(clampedCup)).success).toBe(
      true
    );
  });

  it("treats overflowed unit conversions as unconvertible switches with memory recovery and manualEntry classification", () => {
    const riceProfile = {
      id: "white-rice-cooked",
      displayName: "白飯",
      canonicalName: "rice",
      category: "rice" as const,
      preparations: ["cooked" as const],
      aliases: ["白飯"],
      composite: false,
      nutrientsPer100g: {
        calories: { min: 130, max: 130 },
        protein: { min: 2.7, max: 2.7 },
        carbs: { min: 28.2, max: 28.2 },
        fat: { min: 0.3, max: 0.3 },
      },
      gramsPerUnit: { g: 1, bowl: 200, cup: 186 },
      source: {
        provider: "demo" as const,
        sourceName: "test",
        attribution: "test",
      },
      dataNotice: "test",
      densityBasis: "test",
    };

    const [bigBowls] = createEditableFoodItems([
      makeFood({ portionMin: 20, portionMax: 30, unit: "bowl" }),
    ]);

    // 30 bowls * 200 g/bowl = 6000 g > 5000 -> g must classify under manualEntry
    expect(classifyPortionUnits(bigBowls, riceProfile)).toEqual({
      autoConvertible: ["bowl", "cup"],
      manualEntry: ["g", "ml", "piece"],
      restoreUnit: null,
      isUnconvertibleSwitch: false,
    });

    // Converting 20-30 bowl to g routes through unconvertible switch
    const toGrams = convertPortionUnitWithMemory(bigBowls, "g", riceProfile);
    expect(toGrams.item).toMatchObject({
      unit: "g",
      portionMin: null,
      portionMax: null,
      originalPortionMin: null,
      originalPortionMax: null,
    });
    expect(toGrams.item.portionAnchor).toBeUndefined();
    expect(toGrams.memory?.unknownReason).toBe("unconvertible_switch");
    expect(toGrams.memory?.lastKnownUnit).toBe("bowl");
    expect(toGrams.memory?.byUnit.bowl).toMatchObject({
      unit: "bowl",
      portionMin: 20,
      portionMax: 30,
      originalPortionMin: 20,
      originalPortionMax: 30,
    });

    // Stateless convertPortionUnit also refuses to emit > 5000
    expect(convertPortionUnit(bigBowls, "g", riceProfile)).toMatchObject({
      unit: "g",
      portionMin: null,
      portionMax: null,
    });

    // While in unknown g state, g remains manualEntry and restoreUnit points to bowl
    expect(
      classifyPortionUnits(toGrams.item, riceProfile, {
        memory: toGrams.memory,
      })
    ).toEqual({
      autoConvertible: ["bowl", "cup"],
      manualEntry: ["g", "ml", "piece"],
      restoreUnit: "bowl",
      isUnconvertibleSwitch: true,
    });

    // Multi-hop through piece back to g still stays unknown (does not overflow from bowl memory)
    const toPiece = convertPortionUnitWithMemory(
      toGrams.item,
      "piece",
      riceProfile,
      { memory: toGrams.memory }
    );
    const backToGrams = convertPortionUnitWithMemory(
      toPiece.item,
      "g",
      riceProfile,
      { memory: toPiece.memory }
    );
    expect(backToGrams.item).toMatchObject({
      unit: "g",
      portionMin: null,
      portionMax: null,
    });

    // Switching from unknown g to cup converts cleanly from remembered 20-30 bowl
    const toCup = convertPortionUnitWithMemory(
      toGrams.item,
      "cup",
      riceProfile,
      { memory: toGrams.memory }
    );
    expect(toCup.item.unit).toBe("cup");
    expect(toCup.item.portionMax).not.toBeNull();
    expect(toCup.item.portionMax!).toBeLessThanOrEqual(5000);
    expect(toCup.item.portionAnchor).toMatchObject({
      unit: "bowl",
      portionMin: 20,
      portionMax: 30,
    });

    // Round-trip back to bowl restores exact 20-30 bowl baseline
    const backToBowl = convertPortionUnitWithMemory(
      toGrams.item,
      "bowl",
      riceProfile,
      { memory: toGrams.memory }
    );
    expect(backToBowl.item).toMatchObject({
      unit: "bowl",
      portionMin: 20,
      portionMax: 30,
      originalPortionMin: 20,
      originalPortionMax: 30,
    });
    expect(backToBowl.memory?.unknownReason).toBeUndefined();
  });
});

describe("structured food analysis validation", () => {
  it("accepts a valid structured analysis", () => {
    expect(validateFoodAnalysis(makeAnalysis())).toEqual(makeAnalysis());
    expect(foodEstimateSchema.parse(makeFood())).toEqual(makeFood());
    expect(observedFoodSchema.parse(makeFood())).toEqual(makeFood());
  });

  it("retains visible food with an unknown personal portion, without making it a numeric estimate", () => {
    const unknownPortion = makeFood({
      uncertaintyReasons: ["共用餐盤，未見個人份量。"],
    });
    const analysis = {
      ...makeAnalysis(),
      foods: [{ ...unknownPortion, portionMin: null, portionMax: null }],
    };
    expect(validateFoodAnalysis(analysis).foods[0]).toMatchObject({
      displayName: "白飯",
      portionMin: null,
      portionMax: null,
    });
    expect(foodEstimateSchema.safeParse(analysis.foods[0]).success).toBe(false);
  });

  it.each([
    { portionMin: null, portionMax: 150 },
    { portionMin: 100, portionMax: null },
  ])("rejects a partially unknown portion: %j", (portion) => {
    expect(() =>
      validateFoodAnalysis({
        ...makeAnalysis(),
        foods: [{ ...makeFood(), ...portion }],
      })
    ).toThrow(/portionMin and portionMax must both be null or both be numbers/);
  });

  it("rejects internally inconsistent or out-of-range structured data", () => {
    expect(() =>
      validateFoodAnalysis({ ...makeAnalysis(), foods: [] })
    ).toThrow(/successful analysis must include at least one food/i);

    expect(() =>
      validateFoodAnalysis({
        ...makeAnalysis(),
        foods: [makeFood({ portionMin: 200, portionMax: 100 })],
      })
    ).toThrow(/portionMax must be greater than or equal to portionMin/i);

    expect(() =>
      validateFoodAnalysis({
        ...makeAnalysis(),
        foods: [makeFood({ recognitionConfidence: 1.01 })],
      })
    ).toThrow();

    expect(() =>
      validateFoodAnalysis({
        ...makeAnalysis(),
        analysisStatus: "unable_to_identify",
        foods: [makeFood()],
      })
    ).toThrow(/cannot include guessed foods/i);

    expect(
      validateFoodAnalysis({
        ...makeAnalysis(),
        analysisStatus: "unable_to_identify",
        foods: [],
      }).foods
    ).toEqual([]);
  });

  it("strips unknown model fields while keeping known analysis data", () => {
    const validated = validateFoodAnalysis({
      ...makeAnalysis(),
      extraField: "not-allowed",
      foods: [
        {
          ...makeFood(),
          calories: 999,
        },
      ],
    });

    expect(validated).toEqual(makeAnalysis());
    expect(validated).not.toHaveProperty("extraField");
    expect(validated.foods[0]).not.toHaveProperty("calories");
  });

  it("keeps the OpenAI Structured Outputs schema strict and generation-safe", () => {
    const json = JSON.stringify(foodAnalysisJsonSchema);
    expect(json).toContain("additionalProperties");
    expect(json).not.toContain("minimum");
    expect(json).not.toContain("maximum");
    expect(json).not.toContain("maxItems");
    expect(foodAnalysisJsonSchema.additionalProperties).toBe(false);
    expect(foodAnalysisJsonSchema.required).toEqual([
      "analysisStatus",
      "foods",
      "uncertaintyReasons",
      "visibleEvidence",
      "estimatedInformation",
      "unknownInformation",
    ]);
    expect(foodAnalysisJsonSchema.properties.analysisStatus.enum).toEqual([
      "success",
      "unable_to_identify",
    ]);
    expect(
      foodAnalysisJsonSchema.properties.foods.items.properties.unit.enum
    ).toEqual(["g", "ml", "piece", "bowl", "cup"]);
    expect(
      foodAnalysisJsonSchema.properties.foods.items.properties.portionMin.type
    ).toEqual(["number", "null"]);
    expect(
      foodAnalysisJsonSchema.properties.foods.items.properties.portionMax.type
    ).toEqual(["number", "null"]);
    expect(foodAnalysisJsonSchema.properties.foods.items.required).toContain(
      "identityLevel"
    );
    expect(foodAnalysisJsonSchema.properties.foods.items.required).toContain(
      "preparationMethod"
    );
    expect(
      foodAnalysisJsonSchema.properties.foods.items.additionalProperties
    ).toBe(false);
    expect(
      foodAnalysisJsonSchema.properties.foods.items.properties.identityLevel
        .enum
    ).toEqual(foodIdentityLevels);
  });

  it("requires a dish or ingredient identity level for every food", () => {
    const withoutIdentityLevel = Object.fromEntries(
      Object.entries(makeFood()).filter(([key]) => key !== "identityLevel")
    );

    expect(() =>
      validateFoodAnalysis({
        ...makeAnalysis(),
        foods: [withoutIdentityLevel],
      })
    ).toThrow();

    expect(
      validateFoodAnalysis({
        ...makeAnalysis(),
        foods: [makeFood({ identityLevel: "dish" })],
      }).foods[0]?.identityLevel
    ).toBe("dish");
  });

  it("classifies auto-convertible vs manual units and remembers lastKnownUnit across multi-hop unconvertible switches", () => {
    const milkTeaProfile = {
      id: "iced-milk-tea",
      displayName: "凍奶茶",
      canonicalName: "hk-milk-tea",
      category: "dairy" as const,
      preparations: ["unknown" as const],
      aliases: ["凍奶茶"],
      composite: true,
      nutrientsPer100g: {
        calories: { min: 50, max: 140 },
        protein: { min: 1, max: 3 },
        carbs: { min: 5, max: 18 },
        fat: { min: 2, max: 6 },
      },
      gramsPerUnit: { g: 1, ml: 1.03, cup: 300 },
      source: {
        provider: "kcalcue-reference" as const,
        sourceId: "test",
        sourceName: "test",
        attribution: "test",
      },
      dataNotice: "test",
      densityBasis: "test",
    };
    const [tea] = createEditableFoodItems([
      makeFood({
        displayName: "凍奶茶",
        normalizedName: "iced hong kong milk tea",
        identityLevel: "dish",
        portionMin: 300,
        portionMax: 350,
        unit: "ml",
      }),
    ]);

    const initialClass = classifyPortionUnits(tea, milkTeaProfile);
    expect(initialClass).toEqual({
      autoConvertible: ["g", "ml", "cup"],
      manualEntry: ["piece", "bowl"],
      restoreUnit: null,
      isUnconvertibleSwitch: false,
    });

    const toBowl = convertPortionUnitWithMemory(tea, "bowl", milkTeaProfile);
    expect(toBowl.item.portionMin).toBeNull();
    expect(toBowl.memory?.unknownReason).toBe("unconvertible_switch");
    expect(toBowl.memory?.lastKnownUnit).toBe("ml");

    const bowlClass = classifyPortionUnits(toBowl.item, milkTeaProfile, {
      memory: toBowl.memory,
    });
    expect(bowlClass).toEqual({
      autoConvertible: ["g", "ml", "cup"],
      manualEntry: ["piece", "bowl"],
      restoreUnit: "ml",
      isUnconvertibleSwitch: true,
    });

    // Multi-hop unconvertible switch ml -> bowl -> piece preserves restoreUnit = ml.
    const toPiece = convertPortionUnitWithMemory(
      toBowl.item,
      "piece",
      milkTeaProfile,
      { memory: toBowl.memory }
    );
    expect(toPiece.memory?.lastKnownUnit).toBe("ml");
    expect(
      classifyPortionUnits(toPiece.item, milkTeaProfile, {
        memory: toPiece.memory,
      }).restoreUnit
    ).toBe("ml");

    // Restoring back to ml brings exact original bounds back.
    const restored = convertPortionUnitWithMemory(
      toPiece.item,
      "ml",
      milkTeaProfile,
      { memory: toPiece.memory }
    );
    expect(restored.item.portionMin).toBe(300);
    expect(restored.item.portionMax).toBe(350);
    expect(restored.memory?.unknownReason).toBeUndefined();

    // Unmatched item without profile keeps all units manual-only while still offering restoreUnit after unconvertible switch.
    const [unmatched] = createEditableFoodItems([
      makeFood({
        displayName: "未知菜式",
        normalizedName: "unknown",
        portionMin: 200,
        portionMax: 300,
        unit: "g",
      }),
    ]);
    const unmatchedBowl = convertPortionUnitWithMemory(unmatched, "bowl", null);
    expect(
      classifyPortionUnits(unmatchedBowl.item, null, {
        memory: unmatchedBowl.memory,
      })
    ).toEqual({
      autoConvertible: ["g"],
      manualEntry: ["ml", "piece", "bowl", "cup"],
      restoreUnit: "g",
      isUnconvertibleSwitch: true,
    });
  });
});
