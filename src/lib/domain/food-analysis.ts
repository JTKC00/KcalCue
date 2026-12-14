import { z } from "zod";

export const portionUnits = ["g", "ml", "piece", "bowl", "cup"] as const;
export type PortionUnit = (typeof portionUnits)[number];

export const foodIdentityLevels = ["dish", "ingredient"] as const;
export type FoodIdentityLevel = (typeof foodIdentityLevels)[number];

const confidenceSchema = z.number().min(0).max(1);
const shortTextSchema = z.string().trim().min(1).max(180);

const foodFields = {
  displayName: z.string().trim().min(1).max(80),
  normalizedName: z.string().trim().min(1).max(100),
  identityLevel: z.enum(foodIdentityLevels),
  unit: z.enum(portionUnits),
  recognitionConfidence: confidenceSchema,
  portionConfidence: confidenceSchema,
  uncertaintyReasons: z.array(shortTextSchema).max(8),
  preparationMethod: z.string().trim().min(1).max(120).optional(),
  visibleIngredients: z.array(shortTextSchema).max(12).optional(),
  notes: z.string().trim().min(1).max(240).optional(),
  /**
   * Set after analysis when two milk rows were the same container.
   * Kept off uncertaintyReasons so it does not consume one of the eight slots.
   */
  duplicateMilkNotice: z.string().trim().min(1).max(180).optional(),
  /** Server-generated plant-milk notice, also retained in client and saved analysis. */
  otherMilkNotice: z.string().trim().min(1).max(180).optional(),
  /**
   * Extra same-family milk row held out of the confirmed total until the
   * user says it is a separate serving. Application output, not a model field.
   */
  suspectedDuplicateMilk: z.literal(true).optional(),
};
export function normalizePortionNumber(value: number): number {
  if (!Number.isFinite(value)) return value;
  // Clean IEEE-754 float32 round-trip tails (e.g. 1.1399999856948853 -> 1.14,
  // 1.100000023841858 -> 1.1) while keeping genuine float64 anchor precision
  // (e.g. 400 / 350 = 1.1428571428571428).
  if (Math.fround(value) === value) {
    const clean7 = Number(value.toPrecision(7));
    if (Number.isFinite(clean7) && Math.fround(clean7) === value) {
      return clean7;
    }
  }
  return Number(value.toPrecision(12));
}

const positivePortionSchema = z
  .number()
  .finite()
  .positive()
  .max(5000)
  .transform(normalizePortionNumber);

export const portionAnchorSchema = z
  .object({
    unit: z.enum(portionUnits),
    portionMin: positivePortionSchema,
    portionMax: positivePortionSchema,
    originalPortionMin: positivePortionSchema,
    originalPortionMax: positivePortionSchema,
    unitScale: z.number().finite().positive().max(50_000).optional(),
  })
  .strip()
  .refine((anchor) => anchor.portionMax >= anchor.portionMin, {
    message:
      "portionAnchor.portionMax must be greater than or equal to portionAnchor.portionMin",
    path: ["portionMax"],
  })
  .refine((anchor) => anchor.originalPortionMax >= anchor.originalPortionMin, {
    message:
      "portionAnchor.originalPortionMax must be greater than or equal to portionAnchor.originalPortionMin",
    path: ["originalPortionMax"],
  });

export type PortionAnchor = z.infer<typeof portionAnchorSchema>;

export interface EffectivePortion {
  unit: PortionUnit;
  portionMin: number;
  portionMax: number;
}

export function isValidPortionAnchor(
  anchor: PortionAnchor | null | undefined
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
    anchor.originalPortionMax >= anchor.originalPortionMin &&
    (anchor.unitScale === undefined ||
      (Number.isFinite(anchor.unitScale) && anchor.unitScale > 0))
  );
}

export function effectivePortion(food: {
  unit: PortionUnit;
  portionMin: number | null;
  portionMax: number | null;
  portionAnchor?: PortionAnchor | null;
}): EffectivePortion | null {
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

export function effectiveFoodEstimate(food: {
  unit: PortionUnit;
  portionMin: number;
  portionMax: number;
  portionAnchor?: PortionAnchor | null;
}): EffectivePortion {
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

export function roundDisplayPortion(value: number, unit: PortionUnit): number {
  const precision = unit === "g" || unit === "ml" ? 1 : 100;
  return normalizePortionNumber(
    Math.max(
      0.1,
      Math.round(Number((value * precision).toPrecision(12))) / precision
    )
  );
}

export function formatDisplayPortion(value: number, unit: PortionUnit): string {
  if (!Number.isFinite(value)) return "";
  const normalized = normalizePortionNumber(value);
  const cleaned = Number(normalized.toPrecision(7));
  const text = String(cleaned);
  if (text.includes("e") || text.includes("E")) {
    return String(roundDisplayPortion(normalized, unit));
  }
  const dot = text.indexOf(".");
  if (dot !== -1 && text.length - dot - 1 > 3) {
    return String(roundDisplayPortion(cleaned, unit));
  }
  return text;
}

function displayPortionTolerance(unit: PortionUnit): number {
  return unit === "g" || unit === "ml" ? 0.5001 : 0.0051;
}

export function displayMatchesScaledPortion(
  rawValue: number,
  displayValue: number,
  scale: number,
  displayUnit: PortionUnit
): boolean {
  if (
    !Number.isFinite(rawValue) ||
    !Number.isFinite(displayValue) ||
    !Number.isFinite(scale) ||
    scale <= 0
  ) {
    return false;
  }
  const scaled = rawValue * scale;
  const expected = roundDisplayPortion(scaled, displayUnit);
  if (Math.abs(expected - displayValue) <= 1e-6) return true;
  return (
    Math.abs(Math.max(0.1, scaled) - displayValue) <=
    displayPortionTolerance(displayUnit)
  );
}

export function isPortionAnchorConsistentWithDisplay(item: {
  unit: PortionUnit;
  portionMin: number | null;
  portionMax: number | null;
  originalPortionMin?: number | null;
  originalPortionMax?: number | null;
  portionAnchor?: PortionAnchor | null;
}): boolean {
  if (item.portionAnchor === undefined || item.portionAnchor === null)
    return true;
  if (item.portionMin === null || item.portionMax === null) return false;
  const hasOriginals =
    item.originalPortionMin !== undefined ||
    item.originalPortionMax !== undefined;
  if (
    hasOriginals &&
    (item.originalPortionMin == null || item.originalPortionMax == null)
  ) {
    return false;
  }
  if (!isValidPortionAnchor(item.portionAnchor)) return false;
  const anchor = item.portionAnchor;
  const pairs: Array<readonly [number, number]> = [
    [anchor.portionMin, item.portionMin],
    [anchor.portionMax, item.portionMax],
  ];
  if (
    typeof item.originalPortionMin === "number" &&
    typeof item.originalPortionMax === "number"
  ) {
    pairs.push(
      [anchor.originalPortionMin, item.originalPortionMin],
      [anchor.originalPortionMax, item.originalPortionMax]
    );
  }
  if (anchor.unit === item.unit) {
    if (
      anchor.unitScale !== undefined &&
      Math.abs(anchor.unitScale - 1) > 1e-6
    ) {
      return false;
    }
    return pairs.every(([raw, display]) =>
      displayMatchesScaledPortion(raw, display, 1, item.unit)
    );
  }
  if (anchor.unitScale !== undefined) {
    return pairs.every(([raw, display]) =>
      displayMatchesScaledPortion(raw, display, anchor.unitScale!, item.unit)
    );
  }
  const tol = displayPortionTolerance(item.unit);
  let minScale = 0;
  let maxScale = Number.POSITIVE_INFINITY;
  for (const [raw, display] of pairs) {
    const low = display <= 0.1 + 1e-6 ? 0 : Math.max(0, (display - tol) / raw);
    const high = (display + tol) / raw;
    minScale = Math.max(minScale, low);
    maxScale = Math.min(maxScale, high);
    if (minScale > maxScale) return false;
  }
  return maxScale > 0;
}

// Numeric estimates remain the contract for reference nutrition providers.
export const foodEstimateSchema = z
  .object({
    ...foodFields,
    portionMin: positivePortionSchema,
    portionMax: positivePortionSchema,
  })
  .strip()
  .refine((food) => food.portionMax >= food.portionMin, {
    message: "portionMax must be greater than or equal to portionMin",
    path: ["portionMax"],
  });

// A model can recognize food in a shared platter or an unbounded close-up
// without evidence of the user's own serving. Keep that observation, but do
// not invent a numeric portion merely to satisfy the estimate contract.
export const observedFoodSchema = z
  .object({
    ...foodFields,
    portionMin: positivePortionSchema.nullable(),
    portionMax: positivePortionSchema.nullable(),
  })
  .strip()
  .refine((food) => (food.portionMin === null) === (food.portionMax === null), {
    message: "portionMin and portionMax must both be null or both be numbers",
    path: ["portionMax"],
  })
  .refine(
    (food) =>
      food.portionMin === null ||
      food.portionMax === null ||
      food.portionMax >= food.portionMin,
    {
      message: "portionMax must be greater than or equal to portionMin",
      path: ["portionMax"],
    }
  );

export const foodAnalysisSchema = z
  .object({
    analysisStatus: z.enum(["success", "unable_to_identify"]),
    foods: z.array(observedFoodSchema).max(12),
    uncertaintyReasons: z.array(shortTextSchema).max(12),
    visibleEvidence: z.array(shortTextSchema).max(12),
    estimatedInformation: z.array(shortTextSchema).max(12),
    unknownInformation: z.array(shortTextSchema).max(12),
  })
  .strip()
  .superRefine((analysis, context) => {
    if (analysis.analysisStatus === "success" && analysis.foods.length === 0) {
      context.addIssue({
        code: "custom",
        message: "A successful analysis must include at least one food",
        path: ["foods"],
      });
    }

    if (
      analysis.analysisStatus === "unable_to_identify" &&
      analysis.foods.length > 0
    ) {
      context.addIssue({
        code: "custom",
        message: "An unable-to-identify result cannot include guessed foods",
        path: ["foods"],
      });
    }
  });

export type FoodEstimate = z.infer<typeof foodEstimateSchema>;
export type ObservedFood = z.infer<typeof observedFoodSchema>;
export type FoodAnalysis = z.infer<typeof foodAnalysisSchema>;

// OpenAI Structured Outputs requires additionalProperties=false on every object
// and every property to be required. Nullable properties preserve the domain's
// optional fields; the provider strips those nulls before Zod validation.
// Portion nulls are intentional observations and must survive normalization.
export const foodAnalysisJsonSchema = {
  type: "object",
  required: [
    "analysisStatus",
    "foods",
    "uncertaintyReasons",
    "visibleEvidence",
    "estimatedInformation",
    "unknownInformation",
  ],
  properties: {
    analysisStatus: {
      type: "string",
      enum: ["success", "unable_to_identify"],
    },
    foods: {
      type: "array",
      description:
        "Up to 12 visible foods. When a table or hotpot has more than 12 items, group similar items together so the array length never exceeds 12.",
      items: {
        type: "object",
        properties: {
          displayName: {
            type: "string",
            description:
              "Traditional Chinese (Hong Kong) name. If the carton or label suggests plant milk, use 燕麥奶, 豆漿, or 杏仁奶, not 牛奶.",
          },
          normalizedName: {
            type: "string",
            description:
              "English canonical name. Plant milk must be oat milk, soy milk, or almond milk, not milk or whole milk, when the carton suggests it.",
          },
          identityLevel: {
            type: "string",
            enum: [...foodIdentityLevels],
          },
          portionMin: { type: ["number", "null"] },
          portionMax: { type: ["number", "null"] },
          unit: {
            type: "string",
            enum: [...portionUnits],
          },
          recognitionConfidence: { type: "number" },
          portionConfidence: { type: "number" },
          uncertaintyReasons: {
            type: "array",
            items: { type: "string" },
          },
          preparationMethod: { type: ["string", "null"] },
          visibleIngredients: {
            type: ["array", "null"],
            items: { type: "string" },
          },
          notes: {
            type: ["string", "null"],
            description:
              "Item note. Quote readable carton or label text, including the brand and 燕麥奶, 豆漿, 杏仁奶, 低脂, or 全脂 when the package shows those words.",
          },
        },
        required: [
          "displayName",
          "normalizedName",
          "identityLevel",
          "portionMin",
          "portionMax",
          "unit",
          "recognitionConfidence",
          "portionConfidence",
          "uncertaintyReasons",
          "preparationMethod",
          "visibleIngredients",
          "notes",
        ],
        additionalProperties: false,
      },
    },
    uncertaintyReasons: {
      type: "array",
      items: { type: "string" },
    },
    visibleEvidence: {
      type: "array",
      description:
        "Visible wording and objects. Quote readable carton, bottle, brand, and label text. When packaging shows 燕麥奶, 豆漿, 杏仁奶, 低脂, or 全脂, include those words here even if the drink name is 牛奶.",
      items: { type: "string" },
    },
    estimatedInformation: {
      type: "array",
      items: { type: "string" },
    },
    unknownInformation: {
      type: "array",
      items: { type: "string" },
    },
  },
  additionalProperties: false,
} as const;

export function validateFoodAnalysis(value: unknown): FoodAnalysis {
  return foodAnalysisSchema.parse(value);
}
