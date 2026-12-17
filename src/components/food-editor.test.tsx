// @vitest-environment jsdom
import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { afterEach, expect, it, vi } from "vitest";
import { createEditableFoodItems } from "@/lib/domain/editable-meal";
import { demoFoodAnalysis } from "@/lib/providers/food-vision/demo";
import { LocalNutritionProvider } from "@/lib/nutrition/local-provider";
import { NutritionService } from "@/lib/nutrition/service";
import { FoodEditor } from "./food-editor";

afterEach(() => {
  cleanup();
});

function FoodEditorHarness({
  initialAttempt = 0,
}: {
  initialAttempt?: number;
}) {
  const [item, setItem] = useState(
    () => createEditableFoodItems(demoFoodAnalysis.foods)[0]!
  );
  const [attempt, setAttempt] = useState(initialAttempt);
  const service = new NutritionService(new LocalNutritionProvider());
  const meal = service.calculateMeal([item]);

  return (
    <div>
      <FoodEditor
        number={1}
        item={item}
        calculation={meal.foods[0]!}
        recognition={{ label: "手動輸入" }}
        validationAttempt={attempt}
        onNameChange={(displayName) =>
          setItem((current) => ({ ...current, displayName }))
        }
        onPortionChange={(field, value) =>
          setItem((current) => ({ ...current, [field]: value }))
        }
        onUnitChange={(unit) => setItem((current) => ({ ...current, unit }))}
        onPreset={vi.fn()}
        onDelete={vi.fn()}
      />
      <button type="button" onClick={() => setAttempt((n) => n + 1)}>
        觸發驗證
      </button>
    </div>
  );
}

it("shows inline error on unblurred out-of-range portion when validationAttempt increments and on blur", () => {
  render(<FoodEditorHarness />);
  const minInput = screen.getByLabelText("最少份量") as HTMLInputElement;
  const errorId = `${minInput.id}-error`;

  // Enter out-of-range value without blurring
  fireEvent.change(minInput, { target: { value: "9999" } });
  expect(minInput).not.toHaveAttribute("aria-invalid");
  expect(document.getElementById(errorId)).toBeNull();

  // Trigger submit validation without blurring
  fireEvent.click(screen.getByRole("button", { name: "觸發驗證" }));
  expect(minInput).toHaveAttribute("aria-invalid", "true");
  expect(minInput).toHaveAttribute("aria-describedby", errorId);
  expect(document.getElementById(errorId)).toHaveTextContent(
    "請輸入 0.1 至 5000 的份量。"
  );

  // Editing clears the submit error; blurring while still invalid re-activates it
  fireEvent.change(minInput, { target: { value: "0" } });
  expect(minInput).not.toHaveAttribute("aria-invalid");
  fireEvent.blur(minInput);
  expect(minInput).toHaveAttribute("aria-invalid", "true");
  expect(document.getElementById(errorId)).toHaveTextContent(
    "請輸入 0.1 至 5000 的份量。"
  );

  // Fixing the portion clears error
  fireEvent.change(minInput, { target: { value: "150" } });
  fireEvent.blur(minInput);
  expect(minInput).not.toHaveAttribute("aria-invalid");
  expect(minInput).not.toHaveAttribute("aria-describedby");
  expect(document.getElementById(errorId)).toBeNull();
});

it("shows inline error on blank food-name-input on blur and on submit validation", () => {
  render(<FoodEditorHarness />);
  const nameInput = screen.getByLabelText("食物名稱") as HTMLInputElement;
  const errorId = `${nameInput.id}-error`;

  // Clear without blurring
  fireEvent.change(nameInput, { target: { value: "" } });
  expect(nameInput).not.toHaveAttribute("aria-invalid");
  expect(document.getElementById(errorId)).toBeNull();

  // Submit validation activates inline error
  fireEvent.click(screen.getByRole("button", { name: "觸發驗證" }));
  expect(nameInput).toHaveAttribute("aria-invalid", "true");
  expect(nameInput).toHaveAttribute("aria-describedby", errorId);
  expect(document.getElementById(errorId)).toHaveTextContent(
    "請輸入食物名稱。"
  );

  // Entering a valid name clears the error
  fireEvent.change(nameInput, { target: { value: "白飯" } });
  expect(nameInput).not.toHaveAttribute("aria-invalid");
  expect(nameInput).not.toHaveAttribute("aria-describedby");
  expect(document.getElementById(errorId)).toBeNull();

  // Clearing to whitespace and blurring shows the error
  fireEvent.change(nameInput, { target: { value: "   " } });
  fireEvent.blur(nameInput);
  expect(nameInput).toHaveAttribute("aria-invalid", "true");
  expect(document.getElementById(errorId)).toHaveTextContent(
    "請輸入食物名稱。"
  );
});
