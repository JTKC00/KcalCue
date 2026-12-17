"use client";

import { useRef, useState } from "react";

import { useFocusHandoff } from "@/lib/a11y/use-focus-handoff";
import { PLANT_MILK_PHOTO_NOTICE } from "@/lib/domain/photo-milk-analysis";

import { confidenceCopy, copy, unitCopy } from "@/content/zh-HK";
import {
  formatDisplayPortion,
  portionUnits,
  type PortionUnit,
} from "@/lib/domain/food-analysis";
import {
  classifyPortionUnits,
  type EditableFoodItem,
  type PortionPreset,
  type PortionUnitClassification,
} from "@/lib/domain/editable-meal";
import {
  displayFoodCalories,
  type CalculatedFood,
} from "@/lib/nutrition/calculation";
import { RANGE_RATIO_FOLLOW_UP } from "@/lib/nutrition/recipe-calculator";
import { templateRangeNeedsFollowUp } from "@/lib/nutrition/recipe-templates";
import {
  MERGED_DUPLICATE_MILK_NOTICE,
  SUSPECTED_DUPLICATE_MILK_NOTICE,
} from "@/lib/domain/milk-dedupe";
import {
  contradictoryDairyMilkLabel,
  milkNeedsTypeConfirmation,
  type MealPlantMilkContext,
} from "@/lib/nutrition/canonical";
import {
  PHOTO_MILK_CHOICES,
  type PhotoMilkChoiceId,
} from "@/lib/nutrition/photo-milk";
import { PHOTO_MILK_OTHER_REASON } from "@/lib/nutrition/negative-rules";
import { portionValueAfterProgrammaticFill } from "./portion-fill";
import {
  fieldErrorAria,
  fieldErrorId,
  FormFieldError,
} from "./form-field-error";
import { TrashIcon } from "./icons";

export interface RecognitionBadge {
  label: string;
}

export interface PortionPreviewUpdate {
  raw: string;
  value: number | null;
  valid: boolean;
}

interface FoodEditorProps {
  number?: number;
  item: EditableFoodItem;
  calculation: CalculatedFood;
  recognition: RecognitionBadge;
  mealContext?: MealPlantMilkContext;
  unitClassification?: PortionUnitClassification;
  hasUnitProfile?: boolean;
  validationAttempt?: number;
  onNameChange: (name: string) => void;
  onPortionPreview?: (
    field: "portionMin" | "portionMax",
    preview: PortionPreviewUpdate | null,
    peerAnchor?: number | null
  ) => void;
  onPortionChange: (
    field: "portionMin" | "portionMax",
    value: number | null,
    peerAnchor?: number | null
  ) => void;
  onUnitChange: (unit: PortionUnit) => void;
  onPreset: (preset: PortionPreset) => void;
  onDelete: () => void;
  onMilkChoice?: (choice: PhotoMilkChoiceId) => void;
  onConfirmSeparateMilk?: () => void;
}

const presetLabels: Record<PortionPreset, string> = {
  small: "少 -25%",
  regular: "普通",
  large: "多 +25%",
};

function selectPortion(input: HTMLInputElement) {
  input.select();
}

const PORTION_RANGE_ERROR = "請輸入 0.1 至 5000 的份量。";
const FOOD_NAME_REQUIRED_ERROR = "請輸入食物名稱。";

function isPortionTextInvalid(raw: string): boolean {
  if (!raw) return false;
  const parsed = Number(raw);
  return !Number.isFinite(parsed) || parsed < 0.1 || parsed > 5000;
}

function PortionInput({
  id,
  value,
  peerValue,
  unit,
  validationAttempt = 0,
  onPreview,
  onCommit,
}: {
  id: string;
  value: number | null;
  peerValue: number | null;
  unit: PortionUnit;
  validationAttempt?: number;
  onPreview?: (
    preview: PortionPreviewUpdate | null,
    peerAnchor?: number | null
  ) => void;
  onCommit: (value: number | null, peerAnchor?: number | null) => void;
}) {
  const [editing, setEditing] = useState<{
    text: string;
    unit: PortionUnit;
  } | null>(null);
  const [blurError, setBlurError] = useState(false);
  const [dismissedAttempt, setDismissedAttempt] = useState(0);
  const peerAnchorRef = useRef<{ active: boolean; value: number | null }>({
    active: false,
    value: null,
  });
  const activeEditing = editing && editing.unit === unit ? editing.text : null;
  const formattedValue = value == null ? "" : formatDisplayPortion(value, unit);
  const shown = activeEditing ?? formattedValue;
  const invalidShown = isPortionTextInvalid(shown);
  const showError =
    invalidShown && (blurError || validationAttempt > dismissedAttempt);
  const errorMessage = showError ? PORTION_RANGE_ERROR : "";
  return (
    <>
      <input
        id={id}
        type="number"
        inputMode="decimal"
        min="0.1"
        max="5000"
        step="any"
        value={shown}
        placeholder="未知"
        {...fieldErrorAria(id, errorMessage)}
        onFocus={(event) => {
          event.currentTarget.dataset.portionOnFocus =
            event.currentTarget.value;
          peerAnchorRef.current = { active: true, value: peerValue };
          selectPortion(event.currentTarget);
        }}
        onClick={(event) => {
          selectPortion(event.currentTarget);
        }}
        // A click otherwise drops the caret at the end, so the next digit appends to 150.
        onMouseUp={(event) => {
          event.preventDefault();
        }}
        onChange={(event) => {
          const input = event.currentTarget;
          const native = event.nativeEvent;
          const inserted = native instanceof InputEvent ? native.data : null;
          const inputType =
            native instanceof InputEvent ? native.inputType : "";
          const next = portionValueAfterProgrammaticFill(
            input.dataset.portionOnFocus ?? "",
            input.value,
            inserted,
            inputType
          );
          input.dataset.portionOnFocus = next;
          setEditing({ text: next, unit });
          setBlurError(false);
          setDismissedAttempt(validationAttempt);
          if (!peerAnchorRef.current.active) {
            peerAnchorRef.current = { active: true, value: peerValue };
          }
          if (next === "") {
            onPreview?.(
              { raw: "", value: null, valid: true },
              peerAnchorRef.current.value
            );
          } else {
            const parsed = Number(next);
            if (Number.isFinite(parsed) && parsed >= 0.1 && parsed <= 5000) {
              onPreview?.(
                { raw: next, value: parsed, valid: true },
                peerAnchorRef.current.value
              );
            } else {
              onPreview?.(
                { raw: next, value: null, valid: false },
                peerAnchorRef.current.value
              );
            }
          }
        }}
        onBlur={(event) => {
          const raw = event.currentTarget.value;
          const anchor = peerAnchorRef.current.active
            ? peerAnchorRef.current.value
            : undefined;
          peerAnchorRef.current = { active: false, value: null };
          onPreview?.(null);
          if (activeEditing === null && raw === formattedValue) {
            setBlurError(false);
            setDismissedAttempt(validationAttempt);
            return;
          }
          const number = Number(raw);
          if (!raw) {
            onCommit(null);
            setEditing(null);
            setBlurError(false);
            setDismissedAttempt(validationAttempt);
            return;
          }
          if (!Number.isFinite(number) || number < 0.1 || number > 5000) {
            setBlurError(true);
            return;
          }
          onCommit(number, anchor);
          setEditing(null);
          setBlurError(false);
          setDismissedAttempt(validationAttempt);
        }}
      />
      <FormFieldError as="small" id={fieldErrorId(id)} message={errorMessage} />
    </>
  );
}

function calorieRange(calculation: CalculatedFood): string {
  const calories = displayFoodCalories(calculation);
  if (!calories) return "暫未能計算";
  return `約 ${calories.min}–${calories.max} kcal`;
}

export function FoodEditor({
  number,
  item,
  calculation,
  recognition,
  mealContext,
  unitClassification,
  hasUnitProfile,
  validationAttempt = 0,
  onNameChange,
  onPortionPreview,
  onPortionChange,
  onUnitChange,
  onPreset,
  onDelete,
  onMilkChoice,
  onConfirmSeparateMilk,
}: FoodEditorProps) {
  const [reselectingMilk, setReselectingMilk] = useState(false);
  const [nameBlurred, setNameBlurred] = useState(false);
  const [nameDismissedAttempt, setNameDismissedAttempt] = useState(0);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const unitSelectRef = useRef<HTMLSelectElement | null>(null);
  const firstMilkChoiceRef = useRef<HTMLButtonElement | null>(null);
  const rechooseMilkButtonRef = useRef<HTMLButtonElement | null>(null);
  const { queueFocus } = useFocusHandoff();
  const nutrition = calculation.match;
  const fieldId = `food-${item.id}`;
  const nameFieldId = `${fieldId}-name`;
  const nameBlank = item.displayName.trim() === "";
  const nameErrorMessage =
    nameBlank && (nameBlurred || validationAttempt > nameDismissedAttempt)
      ? FOOD_NAME_REQUIRED_ERROR
      : "";
  const choseOther =
    item.userMilkTypeChoice === "other" ||
    item.otherMilkNotice === PHOTO_MILK_OTHER_REASON ||
    item.uncertaintyReasons.includes(PHOTO_MILK_OTHER_REASON);
  const confirmMilk =
    !choseOther &&
    !item.userMilkTypeChoice &&
    (milkNeedsTypeConfirmation(item, mealContext) ||
      contradictoryDairyMilkLabel(item, mealContext) ||
      item.otherMilkNotice === PLANT_MILK_PHOTO_NOTICE);
  const canRechooseMilk =
    Boolean(onMilkChoice) && (choseOther || Boolean(item.userMilkTypeChoice));
  const showMilkChooser = confirmMilk || (canRechooseMilk && reselectingMilk);
  const resolvedUnitClassification =
    unitClassification ??
    classifyPortionUnits(
      item,
      calculation.profile ?? item.nutritionMatch?.profile ?? null
    );
  const itemHasUnitProfile =
    hasUnitProfile ??
    Boolean(calculation.profile ?? item.nutritionMatch?.profile);
  const mergedMilk =
    Boolean(item.duplicateMilkNotice) ||
    item.uncertaintyReasons.includes(MERGED_DUPLICATE_MILK_NOTICE);
  const suspectedMilk = item.suspectedDuplicateMilk === true;
  const otherUncertainty = item.uncertaintyReasons.find(
    (reason) =>
      reason !== MERGED_DUPLICATE_MILK_NOTICE &&
      reason !== PHOTO_MILK_OTHER_REASON
  );
  const isTemplateFollowUp =
    templateRangeNeedsFollowUp(calculation.match?.profile) &&
    calculation.includedInTotal;
  const isWideComposite =
    !isTemplateFollowUp &&
    calculation.includedInTotal &&
    calculation.profile?.composite === true &&
    calculation.ranges !== null &&
    calculation.ranges.calories.min > 0 &&
    calculation.ranges.calories.max / calculation.ranges.calories.min >
      RANGE_RATIO_FOLLOW_UP &&
    calculation.ranges.calories.max - calculation.ranges.calories.min >= 150;

  return (
    <article className="food-card">
      <div className="food-card-heading">
        <div className="food-index" aria-hidden="true">
          {number ?? (item.displayName.trim().slice(0, 1) || "＋")}
        </div>
        <div className="food-title-wrap">
          <label htmlFor={nameFieldId}>食物名稱</label>
          <input
            ref={nameInputRef}
            id={nameFieldId}
            className="food-name-input"
            list="supported-foods"
            value={item.displayName}
            placeholder="例如：白飯"
            autoComplete="off"
            required
            maxLength={80}
            {...fieldErrorAria(nameFieldId, nameErrorMessage)}
            onChange={(event) => {
              const next = event.currentTarget.value;
              setReselectingMilk(false);
              setNameDismissedAttempt(validationAttempt);
              if (next.trim() !== "") {
                setNameBlurred(false);
              }
              onNameChange(next);
            }}
            onBlur={() => {
              setNameBlurred(true);
            }}
          />
          <FormFieldError
            id={fieldErrorId(nameFieldId)}
            message={nameErrorMessage}
          />
        </div>
        <button
          className="icon-button danger"
          type="button"
          aria-label={`刪除 ${item.displayName || "未命名食物"}`}
          title={copy.deleteFood}
          onClick={onDelete}
        >
          <TrashIcon />
        </button>
      </div>

      <div className="food-summary-line">
        <strong>{calorieRange(calculation)}</strong>
        <span className="confidence-badge">{recognition.label}</span>
        <span
          className={`confidence-badge confidence-${
            nutrition?.includedInTotal ? nutrition.confidence : "low"
          }`}
        >
          {copy.nutritionLabel}：
          {nutrition?.includedInTotal
            ? confidenceCopy[nutrition.confidence]
            : copy.nutritionUnavailable}
        </span>
      </div>

      {showMilkChooser ? (
        <fieldset className="preset-fieldset">
          <legend>請選擇這杯飲品的種類</legend>
          <div className="milk-choice-control">
            {PHOTO_MILK_CHOICES.map((choice, index) => (
              <button
                key={choice.id}
                ref={index === 0 ? firstMilkChoiceRef : undefined}
                type="button"
                onClick={() => {
                  queueFocus([rechooseMilkButtonRef, nameInputRef]);
                  setReselectingMilk(false);
                  onMilkChoice?.(choice.id);
                }}
              >
                {choice.label}
              </button>
            ))}
            {reselectingMilk && !confirmMilk ? (
              <button
                type="button"
                onClick={() => {
                  queueFocus([rechooseMilkButtonRef, nameInputRef]);
                  setReselectingMilk(false);
                }}
              >
                取消
              </button>
            ) : null}
          </div>
        </fieldset>
      ) : canRechooseMilk ? (
        <div className="milk-choice-control">
          <button
            ref={rechooseMilkButtonRef}
            type="button"
            onClick={() => {
              queueFocus([firstMilkChoiceRef, nameInputRef]);
              setReselectingMilk(true);
            }}
          >
            重新選擇飲品種類
          </button>
        </div>
      ) : null}

      <fieldset className="preset-fieldset">
        <legend>快速調整份量</legend>
        <div className="segment-control">
          {(Object.keys(presetLabels) as PortionPreset[]).map((preset) => (
            <button
              key={preset}
              type="button"
              disabled={item.portionMin === null}
              onClick={() => onPreset(preset)}
            >
              {presetLabels[preset]}
            </button>
          ))}
        </div>
      </fieldset>

      <div className="portion-fields">
        <div className="field-group">
          <label htmlFor={`${fieldId}-min`}>最少份量</label>
          <PortionInput
            id={`${fieldId}-min`}
            value={item.portionMin}
            peerValue={item.portionMax}
            unit={item.unit}
            validationAttempt={validationAttempt}
            onPreview={(preview, peerAnchor) =>
              onPortionPreview?.("portionMin", preview, peerAnchor)
            }
            onCommit={(value, peerAnchor) =>
              onPortionChange("portionMin", value, peerAnchor)
            }
          />
        </div>
        <div className="range-divider" aria-hidden="true">
          至
        </div>
        <div className="field-group">
          <label htmlFor={`${fieldId}-max`}>最多份量</label>
          <PortionInput
            id={`${fieldId}-max`}
            value={item.portionMax}
            peerValue={item.portionMin}
            unit={item.unit}
            validationAttempt={validationAttempt}
            onPreview={(preview, peerAnchor) =>
              onPortionPreview?.("portionMax", preview, peerAnchor)
            }
            onCommit={(value, peerAnchor) =>
              onPortionChange("portionMax", value, peerAnchor)
            }
          />
        </div>
        <div className="field-group unit-field">
          <label htmlFor={`${fieldId}-unit`}>單位</label>
          <select
            ref={unitSelectRef}
            id={`${fieldId}-unit`}
            value={item.unit}
            onChange={(event) =>
              onUnitChange(event.currentTarget.value as PortionUnit)
            }
          >
            {resolvedUnitClassification.autoConvertible.length > 0 &&
            resolvedUnitClassification.manualEntry.length > 0 ? (
              <>
                <optgroup
                  label={
                    resolvedUnitClassification.isUnconvertibleSwitch
                      ? "可自動換算／還原"
                      : "可自動換算"
                  }
                >
                  {resolvedUnitClassification.autoConvertible.map((unit) => (
                    <option key={unit} value={unit}>
                      {unitCopy[unit]}
                    </option>
                  ))}
                </optgroup>
                <optgroup label="需手動填寫份量">
                  {resolvedUnitClassification.manualEntry.map((unit) => (
                    <option key={unit} value={unit}>
                      {unitCopy[unit]}
                    </option>
                  ))}
                </optgroup>
              </>
            ) : resolvedUnitClassification.autoConvertible.length > 0 ? (
              <optgroup label="可自動換算">
                {resolvedUnitClassification.autoConvertible.map((unit) => (
                  <option key={unit} value={unit}>
                    {unitCopy[unit]}
                  </option>
                ))}
              </optgroup>
            ) : (
              <optgroup label="需手動填寫份量">
                {portionUnits.map((unit) => (
                  <option key={unit} value={unit}>
                    {unitCopy[unit]}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
        </div>
      </div>

      {item.portionMin === null ? (
        resolvedUnitClassification.isUnconvertibleSwitch ? (
          <>
            <p className="food-uncertainty" role="status">
              {itemHasUnitProfile
                ? `此食物未有「${unitCopy[item.unit]}」的可靠換算，未自動轉為數字。可手動填寫「${unitCopy[item.unit]}」份量，或切回支援換算的單位還原原估算。`
                : `這項食物目前未有營養參考及「${unitCopy[item.unit]}」換算基準，未自動轉為數字。可手動填寫份量，或切回原單位還原原估算。`}
            </p>
            {resolvedUnitClassification.restoreUnit ? (
              <div className="milk-choice-control">
                <button
                  type="button"
                  onClick={() => {
                    queueFocus([unitSelectRef, nameInputRef]);
                    onUnitChange(resolvedUnitClassification.restoreUnit!);
                  }}
                >
                  切回「{unitCopy[resolvedUnitClassification.restoreUnit]}
                  」還原份量
                </button>
              </div>
            ) : null}
          </>
        ) : (
          <p className="food-uncertainty" role="status">
            請核對食物名稱；現有資料不足以判斷你吃了多少。可填寫份量；留空儲存時，本餐
            kcal 會標示為未知。
          </p>
        )
      ) : null}

      {isTemplateFollowUp || isWideComposite ? (
        <p
          className="inline-warning"
          role={isTemplateFollowUp ? "status" : undefined}
        >
          {copy.nutritionRangeFollowUp}
        </p>
      ) : null}

      {calculation.unavailableReason ? (
        <p className="inline-warning">{calculation.unavailableReason}</p>
      ) : nutrition?.reasons[0] ? (
        <p className="food-uncertainty">
          <span>營養：</span>
          {nutrition.reasons[0]}
        </p>
      ) : null}

      {(item.otherMilkNotice || choseOther) &&
      nutrition?.reasons[0] !==
        (item.otherMilkNotice ?? PHOTO_MILK_OTHER_REASON) ? (
        <p className="food-uncertainty" role="status">
          {item.otherMilkNotice ?? PHOTO_MILK_OTHER_REASON}
        </p>
      ) : null}

      {mergedMilk ? (
        <p className="food-uncertainty" role="status">
          {item.duplicateMilkNotice ?? MERGED_DUPLICATE_MILK_NOTICE}
        </p>
      ) : null}

      {suspectedMilk ? (
        <fieldset className="preset-fieldset">
          <legend>{SUSPECTED_DUPLICATE_MILK_NOTICE}</legend>
          <div className="milk-choice-control">
            <button
              type="button"
              onClick={() => {
                queueFocus(nameInputRef);
                onConfirmSeparateMilk?.();
              }}
            >
              係另一份，計入
            </button>
            <button type="button" onClick={onDelete}>
              係重複，移除
            </button>
          </div>
        </fieldset>
      ) : null}

      {otherUncertainty ? (
        <p className="food-uncertainty">
          <span>留意：</span>
          {otherUncertainty}
        </p>
      ) : null}
    </article>
  );
}
