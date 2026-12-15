import { describe, expect, it } from "vitest";

import { APPENDIX_A_DISHES } from "./coverage-benchmark";
import {
  canonicalizeFood,
  normalizeFoodName,
  resolveCuratedDishIdentity,
} from "./canonical";
import { DISH_IDENTITIES } from "./dish-identity";
import { LocalNutritionProvider } from "./local-provider";
import type { FoodEstimate } from "@/lib/domain/food-analysis";

function food(
  displayName: string,
  normalizedName: string,
  identityLevel: FoodEstimate["identityLevel"] = "dish"
): FoodEstimate {
  return {
    displayName,
    normalizedName,
    identityLevel,
    portionMin: 100,
    portionMax: 100,
    unit: "g",
    recognitionConfidence: 0.9,
    portionConfidence: 0.8,
    uncertaintyReasons: [],
  };
}

const provider = new LocalNutritionProvider();

describe("curated dish identities", () => {
  it("gives every Appendix A dish exactly one identity and no shared alias", () => {
    const owners = new Map<string, string>();
    for (const identity of DISH_IDENTITIES) {
      expect(identity.aliases.length).toBeGreaterThan(0);
      const scripts = new Set(identity.aliases.map((alias) => alias.script));
      expect(
        scripts.has("english") ||
          identity.aliases.some((alias) => /[a-z]/i.test(alias.text))
      ).toBe(true);
      for (const alias of identity.aliases) {
        const key = normalizeFoodName(alias.text);
        const owner = owners.get(key);
        expect(
          owner === undefined || owner === identity.id,
          `${key} 同時屬於 ${owner} 與 ${identity.id}`
        ).toBe(true);
        owners.set(key, identity.id);
      }
    }

    const ids = APPENDIX_A_DISHES.map((name) => {
      const resolved = resolveCuratedDishIdentity({
        displayName: name,
        normalizedName: name,
      });
      expect(resolved.status, name).toBe("matched");
      if (resolved.status !== "matched") return "";
      return resolved.identity.id;
    });
    expect(new Set(ids).size).toBe(APPENDIX_A_DISHES.length);
  });

  it("accepts simplified Chinese and the rice-plate spellings", () => {
    expect(
      resolveCuratedDishIdentity({
        displayName: "叉烧碟头饭",
        normalizedName: "叉烧碟头饭",
      })
    ).toMatchObject({
      status: "matched",
      identity: { id: "char-siu-rice-plate", familyId: "rice-plate" },
    });
    expect(
      resolveCuratedDishIdentity({
        displayName: "碗頭飯",
        normalizedName: "碗頭飯",
      })
    ).toMatchObject({
      status: "matched",
      identity: { id: "rice-plate", familyId: "rice-plate" },
    });
    expect(
      resolveCuratedDishIdentity({
        displayName: "阳春面",
        normalizedName: "阳春面",
      })
    ).toMatchObject({
      status: "matched",
      identity: { id: "plain-noodle-soup", familyId: "cha-chaan-teng-noodles" },
    });
  });

  it("keeps char siu rice on the existing profile and the plate off it", () => {
    const rice = provider.resolve(food("叉燒飯", "char siu rice"));
    expect(rice.includedInTotal).toBe(true);
    expect(rice.profile?.id).toBe("siu-mei-rice");
    expect(rice.identity.dishId).toBe("char-siu-rice");
    expect(rice.identity.hasNutritionProfile).toBe(true);

    const plate = provider.resolve(food("叉燒碟頭飯", "char siu rice plate"));
    expect(plate.includedInTotal).toBe(true);
    expect(plate.profile?.id).toBe("template:char-siu-rice-plate");
    expect(plate.profile?.composite).toBe(true);
    expect(plate.identity.dishId).toBe("char-siu-rice-plate");
    expect(plate.identity.familyId).toBe("rice-plate");
    expect(plate.identity.hasNutritionProfile).toBe(true);
    expect(plate).not.toHaveProperty("coverageReason");

    const englishPlate = provider.resolve(
      food("char siu rice plate", "char siu rice plate")
    );
    expect(englishPlate.profile?.id).not.toBe("siu-mei-rice");
    expect(englishPlate.identity.familyId).toBe("rice-plate");
  });

  it("does not let a shorter English name override the Chinese dish", () => {
    const plate = provider.resolve(food("叉燒碟頭飯", "char siu rice"));
    expect(plate.identity.dishId).toBe("char-siu-rice-plate");
    expect(plate.profile?.id).toBe("template:char-siu-rice-plate");
    expect(plate.profile?.id).not.toBe("siu-mei-rice");
    expect(plate.profile?.composite).toBe(true);
    expect(plate.includedInTotal).toBe(true);

    const plain = provider.resolve(food("陽春麵", "noodle soup"));
    expect(plain.identity.dishId).toBe("plain-noodle-soup");
    expect(plain.profile?.id).toBe("template:plain-noodle-soup");
    expect(plain.profile?.id).not.toBe("noodle-soup");
    expect(plain.profile?.composite).toBe(true);
    expect(plain.includedInTotal).toBe(true);

    const genericSoup = provider.resolve(food("湯麵", "noodle soup"));
    expect(genericSoup.profile?.id).toBe("noodle-soup");
    expect(genericSoup.includedInTotal).toBe(true);
  });

  it("refuses to guess when Chinese and English name different dishes", () => {
    const clash = provider.resolve(food("牛肉麵", "wonton noodle soup"));
    expect(clash.includedInTotal).toBe(false);
    expect(clash.profile).toBeNull();
    expect(clash.coverageReason).toBe("AMBIGUOUS_MATCH");
    expect(clash.identity.qualifiers).toContain("ambiguous");
  });

  it("calculates shrimp wonton noodles with its USDA recipe template", () => {
    const match = provider.resolve(food("鮮蝦雲吞麵", "鮮蝦雲吞麵"));
    expect(match.includedInTotal).toBe(true);
    expect(match.profile?.id).toBe("template:shrimp-wonton-noodle-soup");
    expect(match.profile?.composite).toBe(true);
    expect(match.identity.dishId).toBe("shrimp-wonton-noodle-soup");
    expect(match.identity.familyId).toBe("wonton-noodle-soup");
    expect(match.identity.hasNutritionProfile).toBe(true);
    expect(match).not.toHaveProperty("coverageReason");
  });

  it("keeps congee on its existing profile and completes dim sum and macaroni through templates", () => {
    expect(canonicalizeFood(food("白粥", "congee")).hasNutritionProfile).toBe(
      true
    );
    const siuMai = provider.resolve(food("燒賣", "siu mai"));
    expect(siuMai.identity).toMatchObject({
      dishId: "siu-mai",
      familyId: "dim-sum",
      hasNutritionProfile: true,
    });
    expect(siuMai.profile?.id).toBe("template:siu-mai");
    expect(siuMai.profile?.composite).toBe(true);
    expect(siuMai.includedInTotal).toBe(true);
    const macaroni = provider.resolve(food("通粉湯", "macaroni soup"));
    expect(macaroni.identity).toMatchObject({
      dishId: "macaroni-soup-breakfast",
      familyId: "cha-chaan-teng-breakfast",
      hasNutritionProfile: true,
    });
    expect(macaroni.profile?.id).toBe("template:macaroni-soup-breakfast");
    expect(macaroni.includedInTotal).toBe(true);
    expect(macaroni).not.toHaveProperty("coverageReason");
  });

  it("resolves shrimp dumpling aliases in the dim sum family", () => {
    for (const name of ["蝦餃", "鮮蝦餃", "水晶蝦餃"]) {
      const match = provider.resolve(food(name, name));
      expect(match.identity.dishId, name).toBe("har-gow");
      expect(match.identity.familyId, name).toBe("dim-sum");
      expect(match.profile?.id, name).toBe("template:har-gow");
      expect(match.includedInTotal, name).toBe(true);
    }
  });

  it("keeps ham macaroni on the macaroni soup template", () => {
    const ham = provider.resolve(food("火腿通粉", "ham macaroni soup"));
    expect(ham.identity).toMatchObject({
      dishId: "macaroni-soup-breakfast",
      familyId: "cha-chaan-teng-breakfast",
      hasNutritionProfile: true,
    });
    expect(ham.profile?.id).toBe("template:macaroni-soup-breakfast");
    expect(ham.includedInTotal).toBe(true);
  });

  it("leaves a cha chaan teng set meal uncalculated", () => {
    const setMeal = provider.resolve(food("茶餐廳常餐", "茶餐廳常餐"));
    expect(setMeal.includedInTotal).toBe(false);
    expect(setMeal.profile).toBeNull();
    expect(setMeal.coverageReason).toBe("DISH_KNOWN_NO_PROFILE");
    expect(setMeal.identity).toMatchObject({
      dishId: "cha-chaan-teng-set",
      familyId: "cha-chaan-teng-set",
      hasNutritionProfile: false,
    });
    expect(setMeal.reasons[0]).toContain("不套用早餐模板");
    expect(setMeal.profile?.id).not.toBe("template:macaroni-soup-breakfast");
  });

  it("matches modified HK dish names while blocking unsafe partial hits", () => {
    for (const [displayName, normalizedName, expectedProfileId] of [
      ["洋蔥豬扒飯", "onion pork chop rice", "template:pork-chop-rice"],
      ["蟹籽燒賣", "crab roe siu mai", "template:siu-mai"],
      ["酥皮蛋撻", "puff pastry egg tart", "template:egg-tart"],
      ["牛肉漢堡", "beef burger", "template:hamburger"],
      ["三文魚壽司", "salmon sushi", "template:sushi"],
      ["豚骨拉麵", "tonkotsu ramen", "template:ramen"],
    ] as const) {
      const match = provider.resolve(food(displayName, normalizedName));
      expect(match.includedInTotal, displayName).toBe(true);
      expect(match.profile?.id, displayName).toBe(expectedProfileId);
      expect(match.profile?.composite, displayName).toBe(true);
    }

    const mushroomClearSoup = provider.resolve(
      food("蘑菇清湯", "clear mushroom soup", "ingredient")
    );
    expect(mushroomClearSoup.includedInTotal).toBe(true);
    expect(mushroomClearSoup.profile?.id).toBe("clear-soup");

    const creamMushroomSoup = provider.resolve(
      food("忌廉蘑菇湯", "cream of mushroom soup", "ingredient")
    );
    expect(creamMushroomSoup.includedInTotal).toBe(false);
    expect(creamMushroomSoup.profile).toBeNull();

    const setWithMacaroni = provider.resolve(
      food("茶餐廳常餐（火腿通粉）", "cha chaan teng set with ham macaroni")
    );
    expect(setWithMacaroni.includedInTotal).toBe(false);
    expect(setWithMacaroni.identity.dishId).toBe("cha-chaan-teng-set");

    const stirFriedHoFun = provider.resolve(
      food("炒河粉", "stir-fried ho fun")
    );
    expect(stirFriedHoFun.profile?.id).not.toBe("template:ho-fun");

    const tartCrust = provider.resolve(
      food("蛋撻皮", "egg tart crust", "ingredient")
    );
    expect(tartCrust.profile?.id).not.toBe("template:egg-tart");

    const mixedDishes = provider.resolve(
      food("叉燒飯拼燒鵝飯", "char siu and roast goose rice")
    );
    expect(mixedDishes.includedInTotal).toBe(false);
    expect(mixedDishes.coverageReason).toBe("AMBIGUOUS_MATCH");
  });

  it("matches 滑蛋牛肉飯 variants to scrambled-egg-beef-rice without colliding with 牛肉飯 or assuming a bowl weight", () => {
    for (const [displayName, normalizedName] of [
      ["滑蛋牛肉飯", "scrambled egg beef rice"],
      ["滑蛋牛飯", "scrambled egg beef rice"],
      ["牛肉滑蛋飯", "beef with scrambled egg rice"],
      ["炒蛋牛肉飯", "stir-fried egg beef rice"],
    ] as const) {
      const match = provider.resolve(food(displayName, normalizedName));
      expect(match.includedInTotal, displayName).toBe(true);
      expect(match.identity.dishId, displayName).toBe(
        "scrambled-egg-beef-rice"
      );
      expect(match.profile?.id, displayName).toBe(
        "template:scrambled-egg-beef-rice"
      );
      expect(match.profile?.gramsPerUnit, displayName).toEqual({ g: 1 });
      expect(match.profile?.gramsPerUnit.bowl, displayName).toBeUndefined();
      expect(
        match.profile?.nutrientsPerUnit?.bowl,
        displayName
      ).toBeUndefined();
    }

    const beefRice = provider.resolve(food("牛肉飯", "beef rice bowl"));
    expect(beefRice.identity.dishId).not.toBe("scrambled-egg-beef-rice");
  });
});
