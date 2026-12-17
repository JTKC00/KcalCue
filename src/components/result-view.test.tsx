/** @vitest-environment jsdom */

import "../test/setup";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { copy } from "@/content/zh-HK";
import {
  createEditableFoodItems,
  type UnitPortionMemory,
} from "@/lib/domain/editable-meal";
import { foodAnalysisSchema } from "@/lib/domain/food-analysis";
import { SUSPECTED_DUPLICATE_MILK_NOTICE } from "@/lib/domain/milk-dedupe";
import { mealPlantMilkContext } from "@/lib/nutrition/canonical";
import { LocalNutritionProvider } from "@/lib/nutrition/local-provider";
import { PLANT_MILK_CONTRADICTION_REASON } from "@/lib/nutrition/negative-rules";
import { ResultView } from "./result-view";

const noop = vi.fn();

function food(
  displayName: string,
  normalizedName: string,
  identityLevel: "dish" | "ingredient" = "ingredient"
) {
  return {
    displayName,
    normalizedName,
    identityLevel,
    portionMin: 100,
    portionMax: 150,
    unit: "g" as const,
    recognitionConfidence: 0.9,
    portionConfidence: 0.8,
    uncertaintyReasons: [],
  };
}

describe("ResultView coverage copy", () => {
  it("renders both milk notices after the analyze response crosses the shared schema", () => {
    const analysis = foodAnalysisSchema.parse({
      analysisStatus: "success",
      foods: [
        {
          ...food("牛奶", "milk"),
          otherMilkNotice: "包裝顯示植物奶，請核對種類及份量。",
          duplicateMilkNotice: "已合併重複嘅牛奶項目，如果係兩杯可以再加返",
        },
      ],
      uncertaintyReasons: [],
      visibleEvidence: [],
      estimatedInformation: [],
      unknownInformation: [],
    });
    const items = createEditableFoodItems(analysis.foods).map((item) => ({
      ...item,
      entrySource: "photo" as const,
    }));
    render(
      <ResultView
        analysis={analysis}
        items={items}
        mode="live"
        previewUrl={null}
        previewFailed={false}
        isHeic={false}
        onNameChange={noop}
        onPortionChange={noop}
        onUnitChange={noop}
        onPreset={noop}
        onDelete={noop}
        onAdd={noop}
        onReset={noop}
      />
    );
    expect(
      screen.getByText("包裝顯示植物奶，請核對種類及份量。")
    ).toBeInTheDocument();
    expect(
      screen.getByText("已合併重複嘅牛奶項目，如果係兩杯可以再加返")
    ).toBeInTheDocument();
  });

  it("asks before counting a suspected duplicate milk row", async () => {
    const user = userEvent.setup();
    const confirm = vi.fn();
    const remove = vi.fn();
    const analysis = foodAnalysisSchema.parse({
      analysisStatus: "success",
      foods: [
        {
          ...food("燕麥奶", "oat milk"),
          unit: "ml" as const,
          portionMin: 250,
          portionMax: 250,
        },
        {
          ...food("燕麥奶", "oat milk"),
          unit: "ml" as const,
          portionMin: 250,
          portionMax: 250,
          suspectedDuplicateMilk: true,
        },
      ],
      uncertaintyReasons: [],
      visibleEvidence: [],
      estimatedInformation: [],
      unknownInformation: [],
    });
    const provider = new LocalNutritionProvider();
    const items = createEditableFoodItems(
      analysis.foods,
      analysis.foods.map((item) => {
        if (item.portionMin === null || item.portionMax === null)
          throw new Error("portion");
        return provider.resolve({
          ...item,
          portionMin: item.portionMin,
          portionMax: item.portionMax,
          entrySource: "photo",
          userMilkTypeChoice: "oat",
        });
      })
    ).map((item) => ({
      ...item,
      entrySource: "photo" as const,
      userMilkTypeChoice: "oat" as const,
    }));
    render(
      <ResultView
        analysis={analysis}
        items={items}
        mode="live"
        previewUrl={null}
        previewFailed={false}
        isHeic={false}
        onNameChange={noop}
        onPortionChange={noop}
        onUnitChange={noop}
        onPreset={noop}
        onDelete={remove}
        onConfirmSeparateMilk={confirm}
        onAdd={noop}
        onReset={noop}
      />
    );
    expect(
      screen.getAllByText(SUSPECTED_DUPLICATE_MILK_NOTICE).length
    ).toBeGreaterThan(0);
    expect(
      screen.getByRole("heading", { name: "已確認項目合計：約 115–120 kcal" })
    ).toBeInTheDocument();
    expect(
      screen.getByText(/有 1 項飲品可能重複，尚待你確認/)
    ).toBeInTheDocument();
    expect(screen.getByText(/營養參考只包括 1 \/ 2 項/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "係另一份，計入" }));
    expect(confirm).toHaveBeenCalledOnce();
    await user.click(screen.getByRole("button", { name: "係重複，移除" }));
    expect(remove).toHaveBeenCalledOnce();
  });

  it("does not substitute reference calories for an invalid saved correction", () => {
    const provider = new LocalNutritionProvider();
    const foods = [food("白飯", "cooked white rice")];
    const items = createEditableFoodItems(
      foods,
      foods.map((item) => provider.resolve(item))
    );
    render(
      <ResultView
        analysis={null}
        items={items}
        mode="manual"
        calorieCorrection={{ kcal: 650, source: "ai" } as never}
        previewUrl={null}
        previewFailed={false}
        isHeic={false}
        onNameChange={noop}
        onPortionChange={noop}
        onUnitChange={noop}
        onPreset={noop}
        onDelete={noop}
        onAdd={noop}
        onReset={noop}
      />
    );
    expect(
      screen.getByRole("heading", { name: "暫未能計算" })
    ).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("已存的手動卡路里無效");
    expect(screen.getByLabelText("主要營養素估算範圍")).toBeInTheDocument();
  });

  it.each([0, 650])(
    "shows user kcal %s without inventing macros for an unknown food",
    (kcal) => {
      const provider = new LocalNutritionProvider();
      const foods = [food("自訂測試餐", "unknown custom meal", "dish")];
      const items = createEditableFoodItems(
        foods,
        foods.map((item) => provider.resolve(item))
      );
      render(
        <ResultView
          analysis={null}
          items={items}
          mode="manual"
          calorieCorrection={{ kcal, source: "user" }}
          previewUrl={null}
          previewFailed={false}
          isHeic={false}
          onNameChange={noop}
          onPortionChange={noop}
          onUnitChange={noop}
          onPreset={noop}
          onDelete={noop}
          onAdd={noop}
          onReset={noop}
        />
      );
      expect(
        screen.getByRole("heading", { name: `手動記錄：${kcal} kcal` })
      ).toBeInTheDocument();
      expect(
        screen.queryByLabelText("主要營養素估算範圍")
      ).not.toBeInTheDocument();
      expect(
        screen.getByText("營養參考不足；手動卡路里不代表營養素已確認。")
      ).toBeInTheDocument();
    }
  );

  it("keeps HEIC fallback actions on the result sidebar", () => {
    const provider = new LocalNutritionProvider();
    const foods = [food("白飯", "cooked white rice")];
    const items = createEditableFoodItems(
      foods,
      foods.map((item) => provider.resolve(item))
    );

    render(
      <ResultView
        analysis={null}
        items={items}
        mode="demo"
        previewUrl={null}
        previewFailed
        isHeic
        onNameChange={noop}
        onPortionChange={noop}
        onUnitChange={noop}
        onPreset={noop}
        onDelete={noop}
        onAdd={noop}
        onReset={noop}
      />
    );

    expect(screen.getByText("HEIC 相片已選擇")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "記另一餐" })
    ).toBeInTheDocument();
  });

  it("explains partial coverage instead of hiding the meal total", () => {
    const provider = new LocalNutritionProvider();
    const foods = [
      food("白飯", "cooked white rice"),
      food("雞胸肉", "chicken breast"),
      food("青菜", "cooked leafy greens"),
      food("pizza", "pizza", "dish"),
    ];
    const items = createEditableFoodItems(
      foods,
      foods.map((item) => provider.resolve(item))
    );

    render(
      <ResultView
        analysis={null}
        items={items}
        mode="live"
        previewUrl={null}
        previewFailed={false}
        isHeic={false}
        onNameChange={noop}
        onPortionChange={noop}
        onUnitChange={noop}
        onPreset={noop}
        onDelete={noop}
        onAdd={noop}
        onReset={noop}
      />
    );

    expect(screen.getByRole("heading", { name: /kcal/i })).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("3 / 4");
    expect(screen.getByRole("status")).toHaveTextContent("只包括");
  });

  it("hides the meal total when coverage is insufficient", () => {
    const provider = new LocalNutritionProvider();
    const foods = [food("香蕉", "banana"), food("pizza", "pizza", "dish")];
    const items = createEditableFoodItems(
      foods,
      foods.map((item) => provider.resolve(item))
    );

    render(
      <ResultView
        analysis={null}
        items={items}
        mode="live"
        previewUrl={null}
        previewFailed={false}
        isHeic={false}
        onNameChange={noop}
        onPortionChange={noop}
        onUnitChange={noop}
        onPreset={noop}
        onDelete={noop}
        onAdd={noop}
        onReset={noop}
      />
    );

    expect(
      screen.getByRole("heading", { name: "暫未能計算" })
    ).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("1 / 2");
  });

  it("shows the cart-noodle follow-up at the default 100–150 g portion", () => {
    const provider = new LocalNutritionProvider();
    const foods = [food("車仔麵", "車仔麵", "dish")];
    const items = createEditableFoodItems(
      foods,
      foods.map((item) => provider.resolve(item))
    );
    render(
      <ResultView
        analysis={null}
        items={items}
        mode="manual"
        previewUrl={null}
        previewFailed={false}
        isHeic={false}
        onNameChange={noop}
        onPortionChange={noop}
        onUnitChange={noop}
        onPreset={noop}
        onDelete={noop}
        onAdd={noop}
        onReset={noop}
      />
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      copy.nutritionRangeFollowUp
    );
    expect(screen.getByText(/約 45–185 kcal/)).toBeInTheDocument();
  });

  it("renders main#main-content and h1 when standalone, and div and h2 when embedded", () => {
    const provider = new LocalNutritionProvider();
    const foods = [food("白飯", "white rice", "dish")];
    const items = createEditableFoodItems(
      foods,
      foods.map((item) => provider.resolve(item))
    );
    const { container, rerender } = render(
      <ResultView
        analysis={null}
        items={items}
        mode="manual"
        previewUrl={null}
        previewFailed={false}
        isHeic={false}
        onNameChange={noop}
        onPortionChange={noop}
        onUnitChange={noop}
        onPreset={noop}
        onDelete={noop}
        onAdd={noop}
        onReset={noop}
      />
    );

    expect(container.querySelectorAll("main")).toHaveLength(1);
    expect(container.querySelector("main#main-content")).toHaveAttribute(
      "tabindex",
      "-1"
    );
    expect(screen.getByRole("heading", { level: 1 })).toHaveAttribute(
      "id",
      "result-title"
    );

    rerender(
      <ResultView
        embedded
        analysis={null}
        items={items}
        mode="manual"
        previewUrl={null}
        previewFailed={false}
        isHeic={false}
        onNameChange={noop}
        onPortionChange={noop}
        onUnitChange={noop}
        onPreset={noop}
        onDelete={noop}
        onAdd={noop}
        onReset={noop}
      />
    );

    expect(container.querySelectorAll("main")).toHaveLength(0);
    expect(container.querySelector("#main-content")).toBeNull();
    expect(container.querySelectorAll("h1")).toHaveLength(0);
    expect(container.querySelector("h2#result-title")).toBeInTheDocument();
  });

  it("uses passed plantMilkContext for milk chooser visibility and unit classification", () => {
    const provider = new LocalNutritionProvider();
    const milkFood = {
      ...food("鮮奶", "fresh milk"),
      unit: "ml" as const,
      portionMin: 250,
      portionMax: 250,
    };
    const plantMilkContext = mealPlantMilkContext({
      analysis: null,
      mealNote: "其實係燕麥奶",
    });
    const items = createEditableFoodItems(
      [milkFood],
      [provider.resolve(milkFood, plantMilkContext)]
    );

    render(
      <ResultView
        analysis={null}
        plantMilkContext={plantMilkContext}
        items={items}
        mode="manual"
        previewUrl={null}
        previewFailed={false}
        isHeic={false}
        onNameChange={noop}
        onPortionChange={noop}
        onUnitChange={noop}
        onPreset={noop}
        onDelete={noop}
        onMilkChoice={noop}
        onAdd={noop}
        onReset={noop}
      />
    );

    expect(
      screen.getByText(PLANT_MILK_CONTRADICTION_REASON)
    ).toBeInTheDocument();
    expect(screen.getByText("請選擇這杯飲品的種類")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "燕麥奶" })).toBeInTheDocument();

    const unitSelect = screen.getByLabelText("單位");
    const autoGroup = unitSelect.querySelector('optgroup[label="可自動換算"]');
    const manualGroup = unitSelect.querySelector(
      'optgroup[label="需手動填寫份量"]'
    );
    expect(
      Array.from(autoGroup?.querySelectorAll("option") ?? []).map((opt) =>
        opt.getAttribute("value")
      )
    ).toEqual(["ml"]);
    expect(
      Array.from(manualGroup?.querySelectorAll("option") ?? []).map((opt) =>
        opt.getAttribute("value")
      )
    ).toEqual(expect.arrayContaining(["g", "cup"]));
  });

  it("falls back to mealPlantMilkContext({ analysis }) when plantMilkContext is omitted", () => {
    const provider = new LocalNutritionProvider();
    const analysis = foodAnalysisSchema.parse({
      analysisStatus: "success",
      foods: [
        {
          ...food("全脂牛奶", "whole milk"),
          unit: "ml" as const,
          portionMin: 250,
          portionMax: 250,
        },
      ],
      uncertaintyReasons: [],
      visibleEvidence: ["紙盒包裝印有 Oatly 燕麥奶"],
      estimatedInformation: [],
      unknownInformation: [],
    });
    const fallbackContext = mealPlantMilkContext({ analysis });
    const items = createEditableFoodItems(
      analysis.foods,
      analysis.foods.map((item) => {
        if (item.portionMin === null || item.portionMax === null)
          throw new Error("portion");
        return provider.resolve(
          { ...item, portionMin: item.portionMin, portionMax: item.portionMax },
          fallbackContext
        );
      })
    );

    render(
      <ResultView
        analysis={analysis}
        items={items}
        mode="live"
        previewUrl={null}
        previewFailed={false}
        isHeic={false}
        onNameChange={noop}
        onPortionChange={noop}
        onUnitChange={noop}
        onPreset={noop}
        onDelete={noop}
        onMilkChoice={noop}
        onAdd={noop}
        onReset={noop}
      />
    );

    expect(
      screen.getByText(PLANT_MILK_CONTRADICTION_REASON)
    ).toBeInTheDocument();
    expect(screen.getByText("請選擇這杯飲品的種類")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "燕麥奶" })).toBeInTheDocument();
    const unitSelect = screen.getByLabelText("單位");
    expect(
      Array.from(
        unitSelect.querySelectorAll('optgroup[label="可自動換算"] option')
      ).map((opt) => opt.getAttribute("value"))
    ).toEqual(["ml"]);
    expect(
      Array.from(
        unitSelect.querySelectorAll('optgroup[label="需手動填寫份量"] option')
      ).map((opt) => opt.getAttribute("value"))
    ).toEqual(expect.arrayContaining(["g", "cup"]));
  });

  it("transfers focus across milk chooser, unit restore, separate milk confirmation, and food deletion", async () => {
    const { useState } = await import("react");
    const user = userEvent.setup();
    const provider = new LocalNutritionProvider();
    const analysis = foodAnalysisSchema.parse({
      analysisStatus: "success",
      foods: [
        {
          ...food("白飯", "cooked white rice"),
          portionMin: 150,
          portionMax: 200,
          unit: "g" as const,
        },
        {
          ...food("牛奶", "milk"),
          portionMin: 250,
          portionMax: 250,
          unit: "ml" as const,
        },
        {
          ...food("燕麥奶", "oat milk"),
          portionMin: 250,
          portionMax: 250,
          unit: "ml" as const,
          suspectedDuplicateMilk: true,
        },
      ],
      uncertaintyReasons: [],
      visibleEvidence: [],
      estimatedInformation: [],
      unknownInformation: [],
    });
    const initialItems = createEditableFoodItems(
      analysis.foods,
      analysis.foods.map((item) =>
        provider.resolve({
          ...item,
          portionMin: item.portionMin ?? 100,
          portionMax: item.portionMax ?? 100,
          entrySource: "photo",
        })
      )
    ).map((item) => ({
      ...item,
      entrySource: "photo" as const,
    }));

    function InteractiveResult() {
      const [items, setItems] = useState(initialItems);
      const [unitPortionMemory, setUnitPortionMemory] =
        useState<UnitPortionMemory>({});
      return (
        <ResultView
          analysis={analysis}
          items={items}
          unitPortionMemory={unitPortionMemory}
          mode="live"
          previewUrl={null}
          previewFailed={false}
          isHeic={false}
          onNameChange={noop}
          onPortionChange={noop}
          onUnitChange={(id, unit) => {
            if (unit === "piece") {
              setUnitPortionMemory((prev) => ({
                ...prev,
                [id]: {
                  byUnit: {
                    g: {
                      unit: "g",
                      portionMin: 150,
                      portionMax: 200,
                      originalPortionMin: 150,
                      originalPortionMax: 200,
                    },
                  },
                  unknownReason: "unconvertible_switch",
                  lastKnownUnit: "g",
                },
              }));
            } else {
              setUnitPortionMemory((prev) => ({
                ...prev,
                [id]: {
                  byUnit: prev[id]?.byUnit ?? {},
                  lastKnownUnit: unit,
                },
              }));
            }
            setItems((prev) =>
              prev.map((item) =>
                item.id === id
                  ? {
                      ...item,
                      unit,
                      portionMin: unit === "piece" ? null : 150,
                      portionMax: unit === "piece" ? null : 200,
                    }
                  : item
              )
            );
          }}
          onPreset={noop}
          onDelete={(id) =>
            setItems((prev) => prev.filter((item) => item.id !== id))
          }
          onMilkChoice={(id, choice) =>
            setItems((prev) =>
              prev.map((item) =>
                item.id === id ? { ...item, userMilkTypeChoice: choice } : item
              )
            )
          }
          onConfirmSeparateMilk={(id) =>
            setItems((prev) =>
              prev.map((item) =>
                item.id === id
                  ? { ...item, suspectedDuplicateMilk: undefined }
                  : item
              )
            )
          }
          onAdd={noop}
          onReset={noop}
        />
      );
    }

    render(<InteractiveResult />);

    // 1. Selecting a milk choice focuses 重新選擇飲品種類.
    await user.click(screen.getByRole("button", { name: "燕麥奶" }));
    const rechooseBtn = screen.getByRole("button", {
      name: "重新選擇飲品種類",
    });
    expect(document.activeElement).toBe(rechooseBtn);

    // 2. Opening milk chooser focuses the first choice button; cancelling returns focus.
    await user.click(rechooseBtn);
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "全脂牛奶" })
    );
    await user.click(screen.getByRole("button", { name: "取消" }));
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "重新選擇飲品種類" })
    );

    // 3. Restoring an unconvertible unit focuses the unit <select>.
    const unitSelects = screen.getAllByLabelText("單位");
    await user.selectOptions(unitSelects[0], "piece");
    const restoreBtn = screen.getByRole("button", {
      name: /切回「.*」還原份量/,
    });
    await user.click(restoreBtn);
    expect(document.activeElement).toBe(screen.getAllByLabelText("單位")[0]);

    // 4. Confirming separate milk focuses that card's food name input.
    await user.click(screen.getByRole("button", { name: "係另一份，計入" }));
    const nameInputs = screen.getAllByLabelText("食物名稱");
    expect(document.activeElement).toBe(nameInputs[2]);

    // 5. Deleting a middle card focuses the next card's name input.
    await user.click(screen.getByRole("button", { name: "刪除 牛奶" }));
    expect(document.activeElement).toBe(
      screen.getAllByLabelText("食物名稱")[1]
    );

    // 6. Deleting the last card focuses the previous card's name input.
    await user.click(screen.getByRole("button", { name: "刪除 燕麥奶" }));
    expect(document.activeElement).toBe(
      screen.getAllByLabelText("食物名稱")[0]
    );

    // 7. Deleting the only remaining card focuses 新增食物.
    await user.click(screen.getByRole("button", { name: "刪除 白飯" }));
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: copy.addFood })
    );
  });
});
