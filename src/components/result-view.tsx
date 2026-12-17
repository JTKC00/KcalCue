"use client";

import { useMemo, useRef } from "react";
import { useFocusHandoff } from "@/lib/a11y/use-focus-handoff";
import { confidenceCopy, copy } from "@/content/zh-HK";
import { collectActiveUncertaintyReasons } from "@/lib/domain/confidence";
import {
  mealReferenceEligibility,
  mealShowsTotal,
} from "@/lib/nutrition/calculation";
import type { NutritionConfidence } from "@/lib/nutrition/types";
import type {
  FoodAnalysis,
  ObservedFood,
  PortionUnit,
} from "@/lib/domain/food-analysis";
import {
  classifyPortionUnits,
  createEditableFoodItems,
  resolveTrustedUnitProfile,
  type EditableFoodItem,
  type PortionPreset,
  type UnitPortionMemory,
} from "@/lib/domain/editable-meal";
import {
  mealPlantMilkContext,
  normalizeFoodName,
  type MealPlantMilkContext,
} from "@/lib/nutrition/canonical";
import {
  displayMealCalories,
  roundRange,
  type NutrientRange,
} from "@/lib/nutrition/calculation";
import { RANGE_RATIO_FOLLOW_UP } from "@/lib/nutrition/recipe-calculator";
import { LocalNutritionProvider } from "@/lib/nutrition/local-provider";
import { NutritionService } from "@/lib/nutrition/service";
import {
  AlertIcon,
  CheckIcon,
  PlusIcon,
  RefreshIcon,
  ShieldIcon,
} from "./icons";
import {
  FoodEditor,
  type PortionPreviewUpdate,
  type RecognitionBadge,
} from "./food-editor";
import type { PhotoMilkChoiceId } from "@/lib/nutrition/photo-milk";
import { ImagePreviewFallback } from "./image-preview-fallback";
import { RangeRail } from "./range-rail";
import { mealCalories, type MealCalorieCorrection } from "@/lib/meals/calories";

interface ResultViewProps {
  embedded?: boolean;
  analysis: FoodAnalysis | null;
  plantMilkContext?: MealPlantMilkContext;
  items: EditableFoodItem[];
  unitPortionMemory?: UnitPortionMemory;
  mode: "live" | "demo" | "manual";
  nutritionPending?: boolean;
  calorieCorrection?: MealCalorieCorrection | null;
  validationAttempt?: number;
  previewUrl: string | null;
  previewFailed: boolean;
  isHeic: boolean;
  onNameChange: (id: string, name: string) => void;
  onPortionPreview?: (
    id: string,
    field: "portionMin" | "portionMax",
    preview: PortionPreviewUpdate | null,
    peerAnchor?: number | null
  ) => void;
  onPortionChange: (
    id: string,
    field: "portionMin" | "portionMax",
    value: number | null,
    peerAnchor?: number | null
  ) => void;
  onUnitChange: (id: string, unit: PortionUnit) => void;
  onPreset: (id: string, preset: PortionPreset) => void;
  onDelete: (id: string) => void;
  onMilkChoice?: (id: string, choice: PhotoMilkChoiceId) => void;
  onConfirmSeparateMilk?: (id: string) => void;
  onAdd: () => void;
  onReset: () => void;
}

interface FoodRecognition extends RecognitionBadge {
  originalFood?: ObservedFood;
}

function foodRecognition(
  item: EditableFoodItem,
  originalFood: ObservedFood | undefined,
  mode: ResultViewProps["mode"]
): FoodRecognition {
  if (mode === "manual" || item.id.startsWith("manual-"))
    return { label: "手動輸入" };
  if (mode === "demo") return { label: "示範資料" };
  if (!originalFood) return { label: "未有 AI 辨認資料" };
  if (
    normalizeFoodName(item.displayName) !==
      normalizeFoodName(originalFood.displayName) ||
    item.identityLevel !== originalFood.identityLevel
  )
    return { label: "已手動修正" };

  // The model's self-reported score has not been calibrated against real photos.
  // Keep it in the original analysis, but do not present it as accuracy proof.
  return { label: `${copy.recognitionLabel}：請核對`, originalFood };
}

function displayRange(range: NutrientRange, increment = 1): string {
  const rounded = roundRange(range, increment);
  return `${rounded.min}–${rounded.max}`;
}

function weakestNutritionConfidence(
  meal: ReturnType<NutritionService["calculateMeal"]>
): NutritionConfidence | "none" {
  const included = meal.foods
    .map((item) => item.match)
    .filter((match) => match?.includedInTotal);
  if (included.length === 0) return "none";
  if (included.some((match) => match?.confidence === "low")) return "low";
  if (included.some((match) => match?.confidence === "medium")) return "medium";
  return "high";
}

function nutritionSources(
  meal: ReturnType<NutritionService["calculateMeal"]>
): { name: string; sourceName: string }[] {
  return meal.foods.flatMap((item) => {
    if (!item.match?.includedInTotal || !item.profile?.source.sourceName)
      return [];
    const name = item.food.displayName.trim() || copy.emptyName;
    return [{ name, sourceName: item.profile.source.sourceName }];
  });
}

function excludedNutritionReasons(
  meal: ReturnType<NutritionService["calculateMeal"]>
): { name: string; reason: string }[] {
  return meal.foods.flatMap((item) => {
    if (item.includedInTotal) return [];
    const name = item.food.displayName.trim() || copy.emptyName;
    const reason = (item.unavailableReason ?? "暫未計入總數。").replace(
      /[。.]$/,
      ""
    );
    return [{ name, reason }];
  });
}

export function ResultView({
  embedded = false,
  analysis,
  plantMilkContext,
  items,
  unitPortionMemory,
  mode,
  nutritionPending = false,
  calorieCorrection,
  validationAttempt = 0,
  previewUrl,
  previewFailed,
  isHeic,
  onNameChange,
  onPortionPreview,
  onPortionChange,
  onUnitChange,
  onPreset,
  onDelete,
  onMilkChoice,
  onConfirmSeparateMilk,
  onAdd,
  onReset,
}: ResultViewProps) {
  const addFoodButtonRef = useRef<HTMLButtonElement | null>(null);
  const { queueFocus } = useFocusHandoff();
  const provider = useMemo(() => new LocalNutritionProvider(), []);
  const service = useMemo(() => new NutritionService(provider), [provider]);
  const mealContext = useMemo(
    () => plantMilkContext ?? mealPlantMilkContext({ analysis }),
    [analysis, plantMilkContext]
  );
  const meal = useMemo(() => service.calculateMeal(items), [items, service]);
  const originalFoods = useMemo(
    () =>
      new Map(
        createEditableFoodItems(analysis?.foods ?? []).map((food) => [
          food.id,
          food,
        ])
      ),
    [analysis]
  );
  const recognitionSources = items.map((item) =>
    foodRecognition(item, originalFoods.get(item.id), mode)
  );
  const aiFoods = recognitionSources.flatMap((source) =>
    source.originalFood ? [source.originalFood] : []
  );
  const recognitionLabel =
    aiFoods.length === 0 ? "食物來源" : copy.recognitionLabel;
  const recognitionSummary =
    aiFoods.length > 0
      ? `請逐項核對${aiFoods.length < items.length ? `（${aiFoods.length} / ${items.length} 項為 AI 建議）` : ""}`
      : [...new Set(recognitionSources.map((source) => source.label))].join(
          "／"
        ) || "未有 AI 辨認資料";
  const nutritionConfidence = weakestNutritionConfidence(meal);
  const pendingDuplicateCount = items.filter(
    (item) => item.suspectedDuplicateMilk === true
  ).length;
  const showTotal = mealShowsTotal(mealReferenceEligibility(meal));
  const calories = displayMealCalories(meal);
  const finalCalories = mealCalories({ items, mode, calorieCorrection });
  const manualCalories =
    finalCalories.source === "user" ? finalCalories.range : null;
  const midpoint = Math.round((calories.min + calories.max) / 2 / 5) * 5;
  const matchedSources = nutritionSources(meal);
  const excludedReasons = excludedNutritionReasons(meal);
  const wideMealRange =
    showTotal &&
    calories.min > 0 &&
    calories.max / calories.min > RANGE_RATIO_FOLLOW_UP &&
    calories.max - calories.min >= 150;
  const uncertainties = analysis
    ? collectActiveUncertaintyReasons(analysis, items)
    : ["手動輸入未能確認實際重量、隱藏材料及烹調用油。"];

  const Container = embedded ? "div" : "main";
  const TitleHeading = embedded ? "h2" : "h1";

  return (
    <Container
      className="result-page"
      id={embedded ? undefined : "main-content"}
      tabIndex={embedded ? undefined : -1}
    >
      <section className="result-hero" aria-labelledby="result-title">
        <div className="result-hero-copy">
          <p className="board-label">
            {manualCalories ? "本餐卡路里" : copy.resultEyebrow}
          </p>
          {manualCalories ? (
            <TitleHeading id="result-title">
              手動記錄：<span>{manualCalories.min}</span> kcal
            </TitleHeading>
          ) : showTotal && !finalCalories.invalidCorrection ? (
            <TitleHeading id="result-title">
              {pendingDuplicateCount > 0 ? "已確認項目合計：約 " : "約 "}
              <span>
                {calories.min}–{calories.max}
              </span>{" "}
              kcal
            </TitleHeading>
          ) : (
            <TitleHeading id="result-title" className="no-total">
              暫未能計算
            </TitleHeading>
          )}
          <RangeRail
            range={
              manualCalories ??
              (showTotal && !finalCalories.invalidCorrection ? calories : null)
            }
          />
          {manualCalories ? (
            <p className="midpoint">
              {showTotal
                ? `參考估算：約 ${calories.min}–${calories.max} kcal`
                : "營養參考不足；手動卡路里不代表營養素已確認。"}
            </p>
          ) : finalCalories.invalidCorrection ? (
            <p className="midpoint" role="alert">
              已存的手動卡路里無效，請重新填寫或恢復參考估算。
            </p>
          ) : showTotal ? (
            wideMealRange ? (
              <p className="midpoint">
                估算範圍較闊（上限超過下限 2.5
                倍），建議先修正份量或配料，不另列中間值。
              </p>
            ) : (
              <p className="midpoint">
                {pendingDuplicateCount > 0 ? "已確認部分中間估算" : "中間估算"}
                ：約 {midpoint} kcal
              </p>
            )
          ) : null}
        </div>
        {showTotal ? (
          <section
            className="macro-grid"
            aria-label="主要營養素估算範圍"
            aria-live="polite"
          >
            <div className="macro-card macro-protein">
              <span>Protein</span>
              <strong>{displayRange(meal.totals.protein)}g</strong>
              <small>蛋白質</small>
            </div>
            <div className="macro-card macro-carbs">
              <span>Carbs</span>
              <strong>{displayRange(meal.totals.carbs)}g</strong>
              <small>碳水化合物</small>
            </div>
            <div className="macro-card macro-fat">
              <span>Fat</span>
              <strong>{displayRange(meal.totals.fat)}g</strong>
              <small>脂肪</small>
            </div>
          </section>
        ) : null}
        <div className={`mode-chip mode-${mode}`}>
          {mode === "demo"
            ? "示範結果"
            : mode === "manual"
              ? "手動輸入"
              : "AI 分析結果"}
        </div>
      </section>

      <div className="result-grid">
        <div className="result-main-column">
          {pendingDuplicateCount > 0 ? (
            <p className="coverage-notice" role="status">
              <AlertIcon />有 {pendingDuplicateCount}{" "}
              項飲品可能重複，尚待你確認。現時 kcal
              及營養素只計已確認項目，並非整餐完整總量。
            </p>
          ) : null}
          {nutritionPending ? (
            <p className="coverage-notice" role="status">
              <RefreshIcon />
              AI 辨認已完成，正在補查營養參考；你可以先修正餐點。
            </p>
          ) : null}

          <section
            className={`confidence-panel ${nutritionConfidence === "none" ? "confidence-panel-low" : ""}`}
          >
            <div className="confidence-icon">
              {aiFoods.length > 0 || nutritionConfidence === "none" ? (
                <AlertIcon />
              ) : (
                <CheckIcon />
              )}
            </div>
            <div className="confidence-split">
              <span>{recognitionLabel}</span>
              <strong>{recognitionSummary}</strong>
              <span>{copy.nutritionLabel}</span>
              <strong>
                {nutritionConfidence === "none"
                  ? copy.nutritionUnavailable
                  : meal.coverage === "complete"
                    ? confidenceCopy[nutritionConfidence]
                    : `${copy.nutritionIncomplete}（${meal.includedCount} / ${meal.totalCount}）`}
              </strong>
            </div>
          </section>

          {meal.coverage === "partial" ? (
            <p className="coverage-notice" role="status">
              <AlertIcon />
              {copy.partialNutrition} 營養參考只包括 {meal.includedCount} /{" "}
              {meal.totalCount} 項有可靠營養資料的食物。
            </p>
          ) : null}
          {meal.coverage === "insufficient" ? (
            <p className="coverage-notice" role="status">
              <AlertIcon />
              {copy.insufficientNutrition} 目前有 {meal.includedCount} /{" "}
              {meal.totalCount} 項可配對。
            </p>
          ) : null}
          {meal.coverage === "none" ? (
            <p className="coverage-notice" role="status">
              <AlertIcon />
              {copy.noNutrition}
            </p>
          ) : null}

          <section
            className="breakdown-section"
            aria-labelledby="breakdown-title"
          >
            <div className="section-heading-row">
              <div>
                <h2 id="breakdown-title">{copy.foodBreakdown}</h2>
                <p className="subhead">逐項修正</p>
                <p>{copy.foodBreakdownBody}</p>
              </div>
              <span className="item-count">{items.length} 項</span>
            </div>

            <datalist id="supported-foods">
              {provider.listFoods().map((food) => (
                <option key={food.id} value={food.displayName} />
              ))}
            </datalist>

            <div className="food-list">
              {items.map((item, index) => {
                const unitMemory = unitPortionMemory?.[item.id];
                const originalItem = originalFoods.get(item.id) ?? null;
                const { profile: unitProfile } = resolveTrustedUnitProfile(
                  item,
                  {
                    provider,
                    mealContext,
                    memory: unitMemory,
                    existingMatch:
                      meal.foods[index]?.match ?? item.nutritionMatch,
                  }
                );
                const unitClassification = classifyPortionUnits(
                  item,
                  unitProfile,
                  {
                    memory: unitMemory,
                    originalItem,
                  }
                );
                return (
                  <FoodEditor
                    key={item.id}
                    number={index + 1}
                    item={item}
                    calculation={meal.foods[index]}
                    recognition={recognitionSources[index]}
                    mealContext={mealContext}
                    unitClassification={unitClassification}
                    hasUnitProfile={Boolean(unitProfile)}
                    validationAttempt={validationAttempt}
                    onNameChange={(name) => onNameChange(item.id, name)}
                    onPortionPreview={
                      onPortionPreview
                        ? (field, preview, peerAnchor) =>
                            onPortionPreview(
                              item.id,
                              field,
                              preview,
                              peerAnchor
                            )
                        : undefined
                    }
                    onPortionChange={(field, value, peerAnchor) =>
                      onPortionChange(item.id, field, value, peerAnchor)
                    }
                    onUnitChange={(unit) => onUnitChange(item.id, unit)}
                    onPreset={(preset) => onPreset(item.id, preset)}
                    onDelete={() => {
                      const nextItem = items[index + 1];
                      const prevItem = items[index - 1];
                      queueFocus([
                        ...(nextItem
                          ? [
                              () =>
                                document.getElementById(
                                  `food-${nextItem.id}-name`
                                ),
                            ]
                          : []),
                        ...(prevItem
                          ? [
                              () =>
                                document.getElementById(
                                  `food-${prevItem.id}-name`
                                ),
                            ]
                          : []),
                        addFoodButtonRef,
                      ]);
                      onDelete(item.id);
                    }}
                    onMilkChoice={(choice) => onMilkChoice?.(item.id, choice)}
                    onConfirmSeparateMilk={() =>
                      onConfirmSeparateMilk?.(item.id)
                    }
                  />
                );
              })}
            </div>

            <button
              ref={addFoodButtonRef}
              className="button add-food-button"
              type="button"
              onClick={onAdd}
            >
              <PlusIcon />
              {copy.addFood}
            </button>
          </section>

          <section
            className="uncertainty-section"
            aria-labelledby="uncertainty-title"
          >
            <div className="section-heading-row compact">
              <div>
                <h2 id="uncertainty-title">{copy.uncertaintyTitle}</h2>
                <p className="subhead">範圍背後</p>
              </div>
            </div>
            <ul className="reason-list">
              {uncertainties.map((reason) => (
                <li key={reason}>{reason}</li>
              ))}
            </ul>
            <details className="explain-details">
              <summary>{copy.whyRange}</summary>
              <p>{copy.whyRangeBody}</p>
            </details>
            {analysis &&
            (analysis.visibleEvidence.length > 0 ||
              analysis.estimatedInformation.length > 0) ? (
              <details className="explain-details evidence-details">
                <summary>
                  {mode === "demo" ? "示範資料說明" : copy.evidenceTitle}
                </summary>
                <p>
                  {mode === "demo"
                    ? "以下是示範資料，並非所選相片的 AI 分析。"
                    : "以下是原始 AI 分析，可能與你修正後的食物或份量不同。"}
                </p>
                {analysis.visibleEvidence.length > 0 ? (
                  <div>
                    <strong>
                      {mode === "demo" ? "示範內容" : "AI 原判為相片可見"}
                    </strong>
                    <ul>
                      {analysis.visibleEvidence.map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                  </div>
                ) : null}
                {analysis.estimatedInformation.length > 0 ? (
                  <div>
                    <strong>
                      {mode === "demo" ? "示範估算" : "AI 原始估算"}
                    </strong>
                    <ul>
                      {analysis.estimatedInformation.map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </details>
            ) : null}
          </section>
        </div>

        <aside className="result-sidebar" aria-label="相片及資料說明">
          {previewFailed ? (
            <div className="sidebar-photo-card">
              <ImagePreviewFallback isHeic={isHeic} compact />
              <button
                className="button button-secondary"
                type="button"
                onClick={onReset}
              >
                <RefreshIcon />
                {copy.newMeal}
              </button>
            </div>
          ) : previewUrl ? (
            <div className="sidebar-photo-card">
              {/* A local object URL is the appropriate preview source here. */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={previewUrl} alt="今次分析的餐點相片" />
              <button
                className="button button-secondary"
                type="button"
                onClick={onReset}
              >
                <RefreshIcon />
                {copy.newMeal}
              </button>
            </div>
          ) : (
            <button
              className="button button-secondary"
              type="button"
              onClick={onReset}
            >
              <RefreshIcon />
              {copy.newMeal}
            </button>
          )}

          <div className={`sidebar-note ${mode === "demo" ? "demo-note" : ""}`}>
            <strong>
              {mode === "demo"
                ? copy.demoTitle
                : mode === "manual"
                  ? copy.manualTitle
                  : copy.liveTitle}
            </strong>
            <p>
              {mode === "demo"
                ? copy.demoBody
                : mode === "manual"
                  ? copy.manualBody
                  : copy.liveBody}
            </p>
          </div>

          <div className="sidebar-note">
            <ShieldIcon />
            <strong>相片私隱</strong>
            <p>{copy.privacyShort}</p>
          </div>

          <div className="data-notice">
            <span>
              {matchedSources.length > 0 && meal.includedCount < meal.totalCount
                ? `${copy.nutritionSourceTitle}（已計入 ${meal.includedCount} / ${meal.totalCount} 項）`
                : copy.nutritionSourceTitle}
            </span>
            <p>
              {matchedSources.length === 0
                ? copy.localNutritionNotice
                : meal.foods.length === 1 &&
                    matchedSources.length === 1 &&
                    excludedReasons.length === 0
                  ? matchedSources[0]!.sourceName
                  : `${matchedSources.map((entry) => `${entry.name}：${entry.sourceName}`).join("；")}${
                      excludedReasons.length > 0
                        ? `。未計入項目：${excludedReasons.map((entry) => `${entry.name}（${entry.reason}）`).join("；")}。`
                        : ""
                    }`}
            </p>
          </div>
        </aside>
      </div>
    </Container>
  );
}
