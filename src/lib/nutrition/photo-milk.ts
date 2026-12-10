import type { FoodIdentityLevel } from "@/lib/domain/food-analysis";
import {
  contradictoryDairyMilkLabel,
  explicitLowFatMilk,
  explicitSkimMilk,
  genericMilkLabel,
  normalizeFoodName,
  uncertainDairyFatMilk,
} from "./canonical";

/**
 * Photo versus manual milk.
 *
 * A photo item that still reads as 牛奶, 奶, or milk — after temperature,
 * glass, carton, or "drink" wording — is not mapped to USDA whole milk.
 * The food card asks for 全脂牛奶, 低脂牛奶, 燕麥奶, 豆漿, or 其他. That
 * decision uses the names only. identityLevel, a guessed normalizedName
 * such as "whole milk", and meal-level visibleEvidence do not hide the
 * chooser and do not invent a direct calorie. Meal unknownInformation that
 * only says the drink might be milk or plant milk is not plant evidence.
 *
 * Choosing a milk type — either via a chooser button or by manually typing an
 * explicit milk type name in the editor — sets userMilkTypeChoice. Only that
 * flag forces one confirmed milk ingredient, even when the model called the
 * row a dish or left stale milk-type guesses. A model row already named
 * 全脂牛奶 without userMilkTypeChoice is not a user choice: oat-carton notes
 * still fail the plant-milk check. Choosing 其他 stores its note on
 * otherMilkNotice and collapses the chooser until the user explicitly re-opens it.
 *
 * Typed manual 鮮奶 and 牛奶 keep the existing product default: fresh milk
 * with no low-fat or plant-milk evidence maps to whole milk. Manual QA
 * depends on that default. 鮮奶, 全脂, 低脂, and 脫脂 on a photo are explicit
 * dairy qualifiers and follow the same default as manual input.
 */
export const PHOTO_MILK_CHOICES = [
  {
    id: "whole",
    label: "全脂牛奶",
    displayName: "全脂牛奶",
    normalizedName: "whole milk",
    canonicalName: "milk",
    profileId: "whole-milk",
    matchLabels: ["全脂牛奶", "全脂奶", "全脂鮮奶", "全脂鲜奶", "whole milk"],
  },
  {
    id: "low-fat",
    label: "低脂牛奶",
    displayName: "低脂牛奶",
    normalizedName: "low-fat milk",
    canonicalName: "low-fat-milk",
    profileId: "low-fat-milk",
    matchLabels: [
      "低脂牛奶",
      "低脂奶",
      "低脂鮮奶",
      "低脂鲜奶",
      "減脂牛奶",
      "減脂奶",
      "減脂鮮奶",
      "减脂牛奶",
      "减脂奶",
      "low-fat milk",
      "low fat milk",
      "reduced-fat milk",
      "reduced fat milk",
      "semi-skimmed milk",
      "semi skimmed milk",
    ],
  },
  {
    id: "oat",
    label: "燕麥奶",
    displayName: "燕麥奶",
    normalizedName: "oat milk",
    canonicalName: "oat-milk",
    profileId: "oat-milk",
    matchLabels: ["燕麥奶", "燕麦奶", "燕麥奶參考", "oat milk"],
  },
  {
    id: "soy",
    label: "豆漿",
    displayName: "豆漿",
    normalizedName: "soy milk",
    canonicalName: "soy-milk",
    profileId: "unsweetened-soy-milk",
    matchLabels: ["豆漿", "豆浆", "豆奶", "無糖豆漿", "无糖豆浆", "soy milk", "soya milk", "unsweetened soy milk"],
  },
  { id: "other", label: "其他" },
] as const;

export type PhotoMilkChoice = (typeof PHOTO_MILK_CHOICES)[number];
export type PhotoMilkChoiceId = PhotoMilkChoice["id"];
export type ExplicitPhotoMilkChoice = Exclude<PhotoMilkChoice, { id: "other" }>;
/** Set when the user confirms a milk type via chooser button or explicit name entry. Never inferred from raw model output. */
export type UserMilkTypeChoice = PhotoMilkChoiceId;

/**
 * Vision uncertainty that is only about which milk it might be.
 * An explicit card choice drops these sentences. A model label of 全脂奶
 * that still carries 杏仁奶 in uncertaintyReasons is not a user choice
 * and keeps that evidence.
 */
const MILK_TYPE_UNCERTAINTY =
  /低脂|脫脂|脱脂|全脂|鮮奶|植物奶|燕麥|燕麦|豆漿|杏仁奶|(?:^|\s)(?:oat|oats|soy|soya|almond|skim|low fat|reduced fat|whole milk|fresh milk|plant milk)(?:$|\s)/;

export function isMilkTypeUncertainty(reason: string): boolean {
  return MILK_TYPE_UNCERTAINTY.test(normalizeFoodName(reason));
}

export function photoMilkChoiceById(
  choiceId: UserMilkTypeChoice | undefined,
): ExplicitPhotoMilkChoice | null {
  if (!choiceId || choiceId === "other") return null;
  const choice = PHOTO_MILK_CHOICES.find((item) => item.id === choiceId);
  return choice && choice.id !== "other" ? choice : null;
}

const MILK_CHOICE_TEMP_PREFIX = /^(?:(?:熱|热|凍|冻|冰|暖|冷)\s*|(?:hot|iced|cold|warm)\s+)/;

export function photoMilkChoiceByLabel(name: string): ExplicitPhotoMilkChoice | null {
  const normalized = normalizeFoodName(name);
  if (!normalized) return null;
  const text = normalized.replace(MILK_CHOICE_TEMP_PREFIX, "").trim();
  if (!text) return null;
  const choice = PHOTO_MILK_CHOICES.find(
    (item): item is ExplicitPhotoMilkChoice =>
      item.id !== "other" && item.matchLabels.some((label) => normalizeFoodName(label) === text),
  );
  return choice ?? null;
}

type MilkSubject = {
  displayName: string;
  normalizedName: string;
  identityLevel: FoodIdentityLevel;
  uncertaintyReasons: string[];
  preparationMethod?: string;
  visibleIngredients?: string[];
  notes?: string;
  userMilkTypeChoice?: UserMilkTypeChoice;
};

/**
 * A user-confirmed milk choice forces that ingredient and drops stale AI
 * milk-type guesses while preserving other valid uncertainty reasons.
 * A model row named 全脂牛奶 keeps its notes so an oat carton can still
 * contradict dairy milk. Generic 牛奶 stays generic. A model dish already
 * named 全脂, 鮮奶, or 低脂, with no plant, skim, or fat-uncertainty conflict,
 * is one milk ingredient so it does not fall through as an unknown dish.
 */
export function milkResolveSubject<T extends MilkSubject>(food: T): T {
  const choice = photoMilkChoiceById(food.userMilkTypeChoice);
  if (choice) {
    const matchedLabel = photoMilkChoiceByLabel(food.displayName);
    return {
      ...food,
      displayName: matchedLabel?.id === choice.id ? food.displayName : choice.displayName,
      normalizedName: choice.normalizedName,
      identityLevel: "ingredient",
      preparationMethod: undefined,
      visibleIngredients: undefined,
      notes: undefined,
      uncertaintyReasons: food.uncertaintyReasons.filter((reason) => !isMilkTypeUncertainty(reason)),
    };
  }
  if (food.identityLevel !== "dish") return food;
  if (genericMilkLabel(food.displayName)) return food;
  if (contradictoryDairyMilkLabel(food) || uncertainDairyFatMilk(food) || explicitSkimMilk(food)) {
    return food;
  }
  if (explicitLowFatMilk(food)) {
    return {
      ...food,
      identityLevel: "ingredient",
      normalizedName: "low-fat milk",
      preparationMethod: undefined,
      visibleIngredients: undefined,
      notes: undefined,
    };
  }
  const named = normalizeFoodName(`${food.displayName} ${food.normalizedName}`);
  const explicitWhole = /全脂|鮮奶|(?:^|\s)(?:whole milk|fresh milk)(?:$|\s)/.test(named);
  if (!explicitWhole) return food;
  return {
    ...food,
    identityLevel: "ingredient",
    normalizedName: "whole milk",
    preparationMethod: undefined,
    visibleIngredients: undefined,
    notes: undefined,
  };
}
