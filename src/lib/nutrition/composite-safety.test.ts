import { describe, expect, it } from "vitest";

import type { FoodEstimate } from "@/lib/domain/food-analysis";
import { canonicalizeFood, isCompositeIdentity } from "./canonical";
import {
  foodIdentityLevel,
  isCompatibleNutritionIdentity,
  isGenericBaseIngredientProfile,
  profileIdentityLevel,
} from "./compatibility";
import { LocalNutritionProvider } from "./local-provider";
import { localNutritionProfiles } from "./local-data";
import { resolveNutritionMatch } from "./resolver";

function makeFood(
  displayName: string,
  normalizedName: string,
  overrides: Partial<FoodEstimate> = {}
): FoodEstimate {
  return {
    displayName,
    normalizedName,
    identityLevel: "ingredient",
    portionMin: 180,
    portionMax: 260,
    unit: "g",
    recognitionConfidence: 0.92,
    portionConfidence: 0.7,
    uncertaintyReasons: [],
    ...overrides,
  };
}

const provider = new LocalNutritionProvider();

const GENERIC_STARCH_PROTEIN_IDS = new Set([
  "white-rice-cooked",
  "rice-cooked-mixed",
  "noodles-cooked",
  "bread-white",
  "beef-cooked",
  "pork-cooked",
  "chicken-breast-cooked",
  "chicken-thigh-grilled",
]);

describe("live composite regression", () => {
  it("does not treat squid-ink risotto as plain cooked white rice", () => {
    const food = makeFood("墨魚汁意大利飯", "squid ink risotto", {
      identityLevel: "dish",
      visibleIngredients: ["cooked rice", "squid", "stock"],
    });
    const identity = canonicalizeFood(food);
    const match = provider.resolve(food);

    expect(isCompositeIdentity(identity)).toBe(true);
    expect(identity.qualifiers).toContain("composite");
    expect(identity.canonicalName).not.toBe("rice");
    expect(match.includedInTotal).toBe(false);
    expect(match.confidence).not.toBe("high");
    expect(match.confidence).not.toBe("medium");
    expect(match.matchType).toBe("unresolved");
    expect(match.profile?.id).not.toBe("white-rice-cooked");
    expect(match.profile?.canonicalName).not.toBe("rice");
    expect(match.reasons[0]).toContain("不足以代表整道菜");
  });
});

describe("new HK dishes do not inherit generic bases", () => {
  it("does not treat char siu rice as plain rice or pork", () => {
    const food = makeFood("叉燒飯", "char siu rice", { identityLevel: "dish" });
    const match = provider.resolve(food);
    expect(match.includedInTotal).toBe(true);
    expect(match.profile?.id).toBe("siu-mei-rice");
    expect(match.profile?.canonicalName).not.toBe("rice");
    expect(match.profile?.canonicalName).not.toBe("pork");
  });

  it("does not treat milk tea as whole milk", () => {
    const tea = provider.resolve(
      makeFood("港式奶茶", "hong kong milk tea", { identityLevel: "dish" })
    );
    const milk = provider.resolve(makeFood("牛奶", "whole milk"));
    expect(tea.profile?.id).toBe("milk-tea");
    expect(milk.profile?.id).toBe("whole-milk");
    expect(tea.profile?.id).not.toBe(milk.profile?.id);
  });

  it("does not treat soup noodles as plain noodles", () => {
    const match = provider.resolve(
      makeFood("雲吞麵", "wonton noodles", { identityLevel: "dish" })
    );
    expect(match.profile?.id).toBe("template:wonton-noodle-soup");
    expect(match.profile?.canonicalName).not.toBe("noodles");
  });
});

describe("simple base foods still resolve", () => {
  it.each([
    ["白飯", "cooked white rice", "rice", "white-rice-cooked"],
    ["白米飯", "white rice", "rice", "white-rice-cooked"],
    ["紅米飯", "cooked red rice", "rice", "rice-cooked-mixed"],
    ["糙米飯", "brown rice", "rice", "rice-cooked-mixed"],
    ["plain cooked rice", "plain cooked rice", "rice", "white-rice-cooked"],
    ["steamed rice", "steamed rice", "rice", "white-rice-cooked"],
    ["香蕉", "banana", "banana", "banana"],
    ["雞胸肉", "chicken breast", "chicken-breast", "chicken-breast-cooked"],
    ["三文魚", "salmon", "salmon", "salmon-cooked"],
    ["麵", "egg noodles", "noodles", "noodles-cooked"],
  ] as const)(
    "%s stays a simple food match",
    (displayName, normalizedName, canonical, profileId) => {
      const food = makeFood(displayName, normalizedName, {
        portionMin: 100,
        portionMax: 150,
      });
      const identity = canonicalizeFood(food);
      const match = provider.resolve(food);

      expect(identity.canonicalName).toBe(canonical);
      expect(isCompositeIdentity(identity)).toBe(false);
      expect(match.includedInTotal).toBe(true);
      expect(["high", "medium"]).toContain(match.confidence);
      expect(match.profile?.id).toBe(profileId);
    }
  );

  it.each([
    {
      label: "white rice with water and rice in visibleIngredients",
      overrides: { visibleIngredients: ["白米", "水"] },
    },
    {
      label: "white rice with 煮熟 preparationMethod",
      overrides: { preparationMethod: "煮熟" },
    },
    {
      label:
        "white rice with 電飯煲煮 preparationMethod and 香米 visible ingredient",
      overrides: {
        preparationMethod: "電飯煲煮",
        visibleIngredients: ["香米", "水"],
      },
    },
    {
      label: "jasmine white rice normalizedName",
      overrides: { normalizedName: "jasmine white rice" },
    },
    {
      label: "long grain white rice with water",
      overrides: {
        normalizedName: "long grain white rice",
        visibleIngredients: ["white rice", "water"],
      },
    },
  ])(
    "keeps plain 白飯 matched to white-rice-cooked for $label",
    ({ overrides }) => {
      const food = makeFood("白飯", "white rice", {
        portionMin: 280,
        portionMax: 420,
        ...overrides,
      });
      const match = provider.resolve(food);
      expect(match.includedInTotal).toBe(true);
      expect(match.profile?.id).toBe("white-rice-cooked");
      expect(isCompositeIdentity(match.identity)).toBe(false);
    }
  );

  it.each([
    ["油飯", "oily rice"],
    ["雞油飯", "chicken oil rice"],
    ["粟米飯", "corn rice"],
    ["糯米飯", "glutinous rice"],
    ["白飯配雞肉", "white rice with chicken"],
  ] as const)(
    "still blocks composite rice %s from falling back to white-rice-cooked",
    (displayName, normalizedName) => {
      const match = provider.resolve(makeFood(displayName, normalizedName));
      expect(match.profile?.id).not.toBe("white-rice-cooked");
      expect(isCompositeIdentity(match.identity)).toBe(true);
    }
  );
});

describe("composite identity precedence", () => {
  it("ranks longer dish identities above short generic ingredients", () => {
    expect(
      canonicalizeFood(makeFood("墨魚汁意大利飯", "squid ink risotto"))
    ).toMatchObject({
      canonicalName: "risotto",
      category: "mixed",
    });
    expect(
      canonicalizeFood(makeFood("牛肉燴飯", "beef braised rice"))
    ).toMatchObject({
      canonicalName: "braised-rice",
      category: "mixed",
    });
    expect(
      canonicalizeFood(makeFood("芝士焗飯", "cheese baked rice"))
    ).toMatchObject({
      canonicalName: "baked-rice",
      category: "mixed",
    });
    expect(
      canonicalizeFood(makeFood("海鮮炒飯", "seafood fried rice"))
    ).toMatchObject({
      canonicalName: "fried-rice",
    });
    expect(
      canonicalizeFood(makeFood("咖喱雞飯", "curry chicken rice"))
    ).toMatchObject({
      canonicalName: "curry-rice",
    });
    expect(
      canonicalizeFood(makeFood("肉醬意粉", "spaghetti bolognese"))
    ).toMatchObject({
      canonicalName: "bolognese",
    });
    expect(canonicalizeFood(makeFood("Carbonara", "carbonara"))).toMatchObject({
      canonicalName: "carbonara",
    });
    expect(canonicalizeFood(makeFood("炒麵", "fried noodles"))).toMatchObject({
      canonicalName: "fried-noodles",
    });
    expect(canonicalizeFood(makeFood("叉燒飯", "char siu rice"))).toMatchObject(
      {
        canonicalName: "siu-mei-rice",
      }
    );
    expect(canonicalizeFood(makeFood("煲仔飯", "claypot rice"))).toMatchObject({
      canonicalName: "claypot-rice",
    });
    expect(
      canonicalizeFood(makeFood("雲吞麵", "wonton noodles"))
    ).toMatchObject({
      canonicalName: "wonton-noodle-soup",
    });
    expect(canonicalizeFood(makeFood("白粥", "congee"))).toMatchObject({
      canonicalName: "congee",
    });
    expect(canonicalizeFood(makeFood("腸粉", "cheung fun"))).toMatchObject({
      canonicalName: "rice-noodle-roll",
    });
    expect(canonicalizeFood(makeFood("港式奶茶", "milk tea"))).toMatchObject({
      canonicalName: "milk-tea",
    });
  });

  it("does not let protein or rice substrings steal a mixed dish", () => {
    const beefRice = canonicalizeFood(
      makeFood("牛肉燴飯", "beef braised rice")
    );
    expect(beefRice.canonicalName).not.toBe("beef");
    expect(beefRice.canonicalName).not.toBe("rice");
    expect(isCompositeIdentity(beefRice)).toBe(true);

    const mushroomRice = canonicalizeFood(makeFood("蘑菇飯", "mushroom rice"));
    expect(mushroomRice.canonicalName).not.toBe("rice");
    expect(isCompositeIdentity(mushroomRice)).toBe(true);
  });

  it.each([
    ["番茄雞", "tomato chicken"],
    ["雞肉配番茄醬汁", "chicken with tomato sauce"],
    ["雞肉配醬汁", "chicken with savory sauce"],
  ] as const)(
    "keeps protein plus sauce name %s at ingredient level",
    (displayName, normalizedName) => {
      const identity = canonicalizeFood(makeFood(displayName, normalizedName));

      expect(identity.canonicalName).not.toBe("mixed-dish");
      expect(isCompositeIdentity(identity)).toBe(false);
      expect(foodIdentityLevel(identity)).toBe("ingredient");
    }
  );
});

describe("composite vocabulary without recipe aliases", () => {
  it.each([
    ["risotto", "risotto", "risotto"],
    ["意大利飯", "italian rice", "risotto"],
    ["燴飯", "braised rice", "braised-rice"],
    ["焗飯", "baked rice", "baked-rice"],
    ["炒飯", "fried rice", "fried-rice"],
    ["咖喱飯", "curry rice", "curry-rice"],
    ["丼飯", "donburi", "donburi"],
    ["石鍋拌飯", "bibimbap", "bibimbap"],
    ["炒麵", "chow mein", "fried-noodles"],
    ["撈麵", "lo mein", "fried-noodles"],
    ["spaghetti", "spaghetti", "pasta"],
    ["ramen", "ramen", "ramen"],
    ["laksa", "laksa", "laksa"],
    ["pizza", "pizza", "pizza"],
    ["burrito", "burrito", "burrito"],
    ["三文治", "ham sandwich", "sandwich"],
    ["叉燒飯", "char siu rice", "siu-mei-rice"],
    ["燒味飯", "siu mei rice", "siu-mei-rice"],
    ["煲仔飯", "claypot rice", "claypot-rice"],
    ["雲吞麵", "wonton noodles", "wonton-noodle-soup"],
    ["湯麵", "noodle soup", "noodle-soup"],
    ["白粥", "congee", "congee"],
    ["皮蛋瘦肉粥", "pork congee", "congee"],
    ["腸粉", "cheung fun", "rice-noodle-roll"],
    ["奶茶", "milk tea", "milk-tea"],
  ] as const)(
    "classifies %s as a dish, not a generic ingredient",
    (displayName, normalizedName, canonical) => {
      const identity = canonicalizeFood(makeFood(displayName, normalizedName));
      expect(identity.canonicalName).toBe(canonical);
      expect(isCompositeIdentity(identity)).toBe(true);
      expect(foodIdentityLevel(identity)).toBe("dish");
    }
  );
});

describe("generic fallback safety gate", () => {
  it.each([
    ["墨魚汁意大利飯", "squid ink risotto"],
    ["Carbonara", "carbonara"],
    ["Laksa", "laksa"],
    ["Pizza", "pizza"],
  ] as const)(
    "does not include %s via a generic starch or protein profile",
    (displayName, normalizedName) => {
      const match = provider.resolve(makeFood(displayName, normalizedName));
      expect(match.includedInTotal).toBe(false);
      expect(["high", "medium"]).not.toContain(match.confidence);
      expect(
        match.profile?.id && GENERIC_STARCH_PROTEIN_IDS.has(match.profile.id)
      ).toBeFalsy();
      if (match.profile) {
        expect(match.profile.composite).toBe(true);
        expect(
          isCompatibleNutritionIdentity(match.identity, match.profile)
        ).toBe(true);
      }
    }
  );

  it("rejects a composite identity against every generic catalog profile", () => {
    const identity = canonicalizeFood(
      makeFood("墨魚汁意大利飯", "squid ink risotto")
    );
    expect(identity.qualifiers).toContain("composite");

    for (const profile of localNutritionProfiles.filter(
      (item) => !item.composite
    )) {
      expect(isGenericBaseIngredientProfile(profile)).toBe(true);
      expect(profileIdentityLevel(profile)).toBe("ingredient");
      expect(isCompatibleNutritionIdentity(identity, profile)).toBe(false);

      const match = resolveNutritionMatch(
        makeFood("墨魚汁意大利飯", "squid ink risotto"),
        [profile]
      );
      expect(match.includedInTotal).toBe(false);
      expect(match.matchType).toBe("unresolved");
    }
  });

  it.each([
    ["餃子", "dumpling", "dumpling-cooked"],
    ["炒飯", "fried rice", "fried-rice"],
    ["炒白飯", "fried white rice", "fried-rice"],
    ["炒隔夜飯", "fried leftover rice", "fried-rice"],
    ["炒麵", "fried noodles", "fried-noodles"],
    ["咖喱雞飯", "curry chicken rice", "curry-rice"],
    ["牛肉燴飯", "beef braised rice", "braised-rice"],
    ["芝士焗飯", "cheese baked rice", "baked-rice"],
    [
      "燒烤蛋白質雜菜沙律碗",
      "grilled protein mixed vegetable salad bowl",
      "protein-vegetable-salad",
    ],
    ["雞胸沙拉", "chicken breast salad", "protein-vegetable-salad"],
    ["凱撒雞沙律", "chicken caesar salad", "creamy-salad"],
    ["吞拿魚通粉沙律", "tuna macaroni salad", "creamy-salad"],
    ["蛋黃醬薯仔沙律", "potato salad with mayonnaise", "creamy-salad"],
    ["肉醬意粉", "spaghetti bolognese", "template:bolognese"],
  ] as const)(
    "allows the curated %s composite profile",
    (displayName, normalizedName, profileId) => {
      const match = provider.resolve(
        makeFood(displayName, normalizedName, {
          identityLevel: "dish",
          unit: "g",
          portionMin: 180,
          portionMax: 260,
        })
      );
      expect(match.identity.qualifiers).toContain("composite");
      expect(match.profile?.id).toBe(profileId);
      expect(match.profile?.composite).toBe(true);
      expect(match.profile?.nutrientsPer100g.calories.max).toBeGreaterThan(
        match.profile?.nutrientsPer100g.calories.min ?? 0
      );
      expect(match.includedInTotal).toBe(true);
      expect(
        match.profile &&
          isCompatibleNutritionIdentity(match.identity, match.profile)
      ).toBe(true);
    }
  );

  it("honours a dish-level vision label instead of matching a base ingredient", () => {
    const match = provider.resolve(
      makeFood("白飯", "cooked white rice", { identityLevel: "dish" })
    );

    expect(match.identity.canonicalName).toBe("mixed-dish");
    expect(match.identity.qualifiers).toContain("composite");
    expect(match.profile).toBeNull();
    expect(match.includedInTotal).toBe(false);
  });
});
