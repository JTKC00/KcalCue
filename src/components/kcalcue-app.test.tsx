/** @vitest-environment jsdom */

import "../test/setup";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { demoFoodAnalysis } from "@/lib/providers/food-vision/demo";
import { createEditableFoodItems } from "@/lib/domain/editable-meal";
import { LocalNutritionProvider } from "@/lib/nutrition/local-provider";
import { mealPlantMilkContext } from "@/lib/nutrition/canonical";
import { enrichmentContextKey } from "@/lib/nutrition/client";
import { LOW_FAT_MILK_UNCALCULATED_REASON, PHOTO_GENERIC_MILK_CONFIRMATION_REASON, PLANT_MILK_CONTRADICTION_REASON } from "@/lib/nutrition/negative-rules";
import { MERGED_DUPLICATE_MILK_NOTICE } from "@/lib/domain/milk-dedupe";
import { duplicateGenericMilkCartonAnalysis } from "@/lib/nutrition/duplicate-milk-carton.fixture";
import { oatMilkCartonPhotoAnalysis } from "@/lib/nutrition/oat-milk-photo.fixture";
import { mealInputSchema, newDraft } from "@/lib/meals/types";
import { copy } from "@/content/zh-HK";
import { KcalCueApp } from "./kcalcue-app";

function pngFile() {
  return new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], "meal.png", {
    type: "image/png",
  });
}

describe("KcalCueApp analysis cancel", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "URL",
      Object.assign(URL, {
        createObjectURL: vi.fn(() => "blob:meal"),
        revokeObjectURL: vi.fn(),
      }),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("returns to the selected photo without treating cancel as an unknown error", async () => {
    const user = userEvent.setup();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(new DOMException("Aborted", "AbortError"));
            });
          }),
      ),
    );

    render(<KcalCueApp initialProviderMode="demo" />);

    const libraryInput = document.querySelectorAll<HTMLInputElement>('input[type="file"]')[1];
    expect(libraryInput).toBeDefined();
    await user.upload(libraryInput!, pngFile());
    await user.click(screen.getByRole("button", { name: /開始分析/ }));

    expect(await screen.findByRole("button", { name: "取消分析" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "取消分析" }));

    expect(screen.getByRole("button", { name: /開始分析/ })).toBeEnabled();
    expect(screen.queryByText("今次未能完成分析")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("clears the parent photo when an oversized replacement is rejected", async () => {
    const user = userEvent.setup();
    const onPhotoSelected = vi.fn();
    render(<KcalCueApp initialProviderMode="demo" onPhotoSelected={onPhotoSelected} />);

    const libraryInput = document.querySelectorAll<HTMLInputElement>('input[type="file"]')[1];
    const first = pngFile();
    await user.upload(libraryInput, first);
    expect(onPhotoSelected).toHaveBeenCalledWith(first);

    const oversized = new File([new Uint8Array(10 * 1024 * 1024 + 1)], "large.png", {
      type: "image/png",
    });
    await user.upload(libraryInput, oversized);

    expect(onPhotoSelected).toHaveBeenLastCalledWith(null);
    expect(screen.queryByAltText("已選擇的餐點相片預覽")).not.toBeInTheDocument();
  });

  it("clears the parent photo when a replacement has an unsupported format", async () => {
    const user = userEvent.setup();
    const onPhotoSelected = vi.fn();
    render(<KcalCueApp initialProviderMode="demo" onPhotoSelected={onPhotoSelected} />);
    const libraryInput = document.querySelectorAll<HTMLInputElement>('input[type="file"]')[1];
    await user.upload(libraryInput, pngFile());

    fireEvent.change(libraryInput, {
      target: { files: [new File(["image"], "meal.tiff", { type: "image/tiff" })] },
    });

    expect(onPhotoSelected).toHaveBeenLastCalledWith(null);
    expect(screen.queryByAltText("已選擇的餐點相片預覽")).not.toBeInTheDocument();
  });

  it("clears the parent photo when the replacement preview cannot be created", async () => {
    const user = userEvent.setup();
    const onPhotoSelected = vi.fn();
    render(<KcalCueApp initialProviderMode="demo" onPhotoSelected={onPhotoSelected} />);
    const libraryInput = document.querySelectorAll<HTMLInputElement>('input[type="file"]')[1];
    await user.upload(libraryInput, pngFile());
    vi.mocked(URL.createObjectURL).mockImplementationOnce(() => { throw new Error("preview failed"); });

    await user.upload(libraryInput, new File(["second"], "second.png", { type: "image/png" }));

    expect(onPhotoSelected).toHaveBeenLastCalledWith(null);
    expect(screen.queryByAltText("已選擇的餐點相片預覽")).not.toBeInTheDocument();
  });

  it("completes a demo analysis after cancel is not pressed without consuming server /api/analyze quota, allowing unlimited visitor demo runs and live->demo fallback under 429", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async () =>
      Response.json({ error: { code: "rate_limited" } }, { status: 429, headers: { "Retry-After": "60" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const view = render(<KcalCueApp initialProviderMode="demo" />);
    const libraryInput = document.querySelectorAll<HTMLInputElement>('input[type="file"]')[1];
    await user.upload(libraryInput!, pngFile());
    await user.click(screen.getByRole("button", { name: /開始分析/ }));

    expect(await screen.findByRole("heading", { name: /約 .*kcal/ })).toBeInTheDocument();
    expect(screen.getByText("示範結果")).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();

    // Even when /api/analyze returns 429 rate_limited in live mode, switching to demo succeeds locally.
    view.unmount();
    render(<KcalCueApp initialProviderMode="live" />);
    await user.upload(document.querySelectorAll<HTMLInputElement>('input[type="file"]')[1]!, pngFile());
    await user.click(screen.getByRole("button", { name: /開始分析/ }));
    expect(await screen.findByRole("button", { name: copy.useDemo })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: copy.useDemo }));
    expect(await screen.findByRole("heading", { name: /約 .*kcal/ })).toBeInTheDocument();
    expect(screen.getByText("示範結果")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps an unknown personal portion blank until the user enters their own amount", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async () => Response.json({ mode: "live", analysis: {
      ...demoFoodAnalysis,
      foods: [{ ...demoFoodAnalysis.foods[0], portionMin: null, portionMax: null }],
    } }));
    vi.stubGlobal("fetch", fetchMock);
    const onDraftChange = vi.fn();
    render(<KcalCueApp initialProviderMode="live" onDraftChange={onDraftChange} />);
    await user.upload(document.querySelectorAll<HTMLInputElement>('input[type="file"]')[1], pngFile());
    await user.click(screen.getByRole("button", { name: /開始分析/ }));
    expect(await screen.findByRole("heading", { name: "暫未能計算" })).toBeInTheDocument();
    expect(screen.getByText(/請核對食物名稱；現有資料不足以判斷你吃了多少/)).toBeInTheDocument();
    expect(screen.getByLabelText("最少份量")).toHaveValue(null);
    expect(onDraftChange.mock.lastCall?.[0].items[0]).toMatchObject({ portionMin: null, portionMax: null });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await user.type(screen.getByLabelText("最少份量"), "100");
    await user.tab();
    expect(await screen.findByRole("heading", { name: /約 .*kcal/ })).toBeInTheDocument();
    expect(onDraftChange.mock.lastCall?.[0].items[0]).toMatchObject({ portionMin: 100, portionMax: 100 });
  });

  it("does not show a late nutrition response after the user starts another meal", async () => {
    const user = userEvent.setup();
    let completeNutrition: (response: Response) => void = () => {};
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "/api/analyze") return Response.json({ mode: "live", analysis: {
        ...demoFoodAnalysis, foods: [{ ...demoFoodAnalysis.foods[0], displayName: "未知餐點", normalizedName: "未知餐點" }],
      } });
      return new Promise<Response>(resolve => { completeNutrition = resolve; });
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<KcalCueApp initialProviderMode="live" />);
    await user.upload(document.querySelectorAll<HTMLInputElement>('input[type="file"]')[1], pngFile());
    await user.click(screen.getByRole("button", { name: /開始分析/ }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(screen.getByText("AI 分析結果")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "記另一餐" }));
    await act(async () => { completeNutrition(Response.json({ matches: [] })); });
    expect(screen.getByRole("heading", { name: /一張相/ })).toBeInTheDocument();
    expect(screen.queryByText("食物明細")).not.toBeInTheDocument();
  });

  it("shows a completed AI result before slow nutrition and never retries AI when nutrition times out", async () => {
    const user = userEvent.setup();
    const timerSpy = vi.spyOn(window, "setTimeout");
    let completeNutrition: (response: Response) => void = () => {};
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "/api/analyze") return Response.json({ mode: "live", analysis: {
        ...demoFoodAnalysis, foods: [{ ...demoFoodAnalysis.foods[0], displayName: "帶子", normalizedName: "scallops" }],
      } });
      return new Promise<Response>(resolve => { completeNutrition = resolve; });
    });
    vi.stubGlobal("fetch", fetchMock);
    const onDraftChange = vi.fn();
    render(<KcalCueApp initialProviderMode="live" onDraftChange={onDraftChange} />);
    await user.upload(document.querySelectorAll<HTMLInputElement>('input[type="file"]')[1], pngFile());
    await user.click(screen.getByRole("button", { name: /開始分析/ }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    expect(screen.getByText("AI 分析結果")).toBeInTheDocument();
    expect(screen.getByText(/正在補查營養參考/)).toBeInTheDocument();
    const nutritionTimeout = timerSpy.mock.calls.find(([, ms]) => ms === 15_000)?.[0];
    expect(typeof nutritionTimeout).toBe("function");
    await act(async () => { if (typeof nutritionTimeout === "function") nutritionTimeout(); });
    expect(screen.getByText("AI 分析結果")).toBeInTheDocument();
    expect(screen.queryByText(/正在補查營養參考/)).not.toBeInTheDocument();
    expect(onDraftChange.mock.lastCall?.[0].items[0].nutritionMatch.reasons[0])
      .toBe(copy.nutritionLookupFailed);
    expect(screen.queryByText("今次未能完成分析")).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.filter(([url]) => url === "/api/analyze")).toHaveLength(1);

    await act(async () => { completeNutrition(Response.json({ matches: [] })); });
    expect(screen.getByText("AI 分析結果")).toBeInTheDocument();
    expect(onDraftChange.mock.lastCall?.[0].items[0].nutritionMatch.reasons[0])
      .toBe(copy.nutritionLookupFailed);
  });

  it("adds a completed nutrition match to an unchanged AI food", async () => {
    const user = userEvent.setup();
    const remoteMatch = new LocalNutritionProvider().resolve(demoFoodAnalysis.foods[0]);
    let completeNutrition: (response: Response) => void = () => {};
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "/api/analyze") return Response.json({ mode: "live", analysis: {
        ...demoFoodAnalysis, foods: [{ ...demoFoodAnalysis.foods[0], displayName: "帶子", normalizedName: "scallops" }],
      } });
      return new Promise<Response>(resolve => { completeNutrition = resolve; });
    });
    vi.stubGlobal("fetch", fetchMock);
    const onDraftChange = vi.fn();
    render(<KcalCueApp initialProviderMode="live" onDraftChange={onDraftChange} />);
    await user.upload(document.querySelectorAll<HTMLInputElement>('input[type="file"]')[1], pngFile());
    await user.click(screen.getByRole("button", { name: /開始分析/ }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(onDraftChange.mock.lastCall?.[0].items[0].nutritionMatch?.includedInTotal).toBe(false);

    await act(async () => { completeNutrition(Response.json({ matches: [remoteMatch] })); });
    expect(onDraftChange.mock.lastCall?.[0].items[0].nutritionMatch?.profile?.id)
      .toBe(remoteMatch.profile?.id);
    expect(screen.queryByText(/正在補查營養參考/)).not.toBeInTheDocument();
  });

  it("does not replace a user's name correction with a late nutrition match", async () => {
    const user = userEvent.setup();
    const unknownFood = { ...demoFoodAnalysis.foods[0], displayName: "帶子", normalizedName: "scallops" };
    const remoteMatch = new LocalNutritionProvider().resolve(demoFoodAnalysis.foods[0]);
    expect(remoteMatch.includedInTotal).toBe(true);
    let completeNutrition: (response: Response) => void = () => {};
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "/api/analyze") return Response.json({ mode: "live", analysis: {
        ...demoFoodAnalysis, foods: [unknownFood],
      } });
      return new Promise<Response>(resolve => { completeNutrition = resolve; });
    });
    vi.stubGlobal("fetch", fetchMock);
    const onDraftChange = vi.fn();
    render(<KcalCueApp initialProviderMode="live" onDraftChange={onDraftChange} />);
    await user.upload(document.querySelectorAll<HTMLInputElement>('input[type="file"]')[1], pngFile());
    await user.click(screen.getByRole("button", { name: /開始分析/ }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    const name = screen.getByRole("combobox", { name: "食物名稱" });
    await user.clear(name);
    await user.type(name, "banana");
    const corrected = onDraftChange.mock.lastCall?.[0].items[0].nutritionMatch;
    expect(corrected?.includedInTotal).toBe(true);
    expect(corrected?.profile?.id).not.toBe(remoteMatch.profile?.id);

    await act(async () => { completeNutrition(Response.json({ matches: [remoteMatch] })); });
    expect(onDraftChange.mock.lastCall?.[0].items[0].nutritionMatch?.profile?.id)
      .toBe(corrected.profile.id);
    expect(name).toHaveValue("banana");
  });

  it("assigns a new attempt ID to each explicit Live analysis without an automatic retry", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json(
      { error: { code: "service_unavailable" } }, { status: 503 },
    ));
    vi.stubGlobal("fetch", fetchMock);
    render(<KcalCueApp initialProviderMode="live" />);
    await user.upload(document.querySelectorAll<HTMLInputElement>('input[type="file"]')[1], pngFile());
    await user.click(screen.getByRole("button", { name: /開始分析/ }));
    expect(await screen.findByRole("heading", { name: "AI 服務暫時有問題" })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "再試一次" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const ids = fetchMock.mock.calls.map(([, init]) => (init?.body as FormData).get("attemptId"));
    expect(ids).toHaveLength(2);
    expect(ids.every((id) => typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id))).toBe(true);
    expect(ids[0]).not.toBe(ids[1]);
  });

  it("merges a duplicated milk carton and waits for a dairy choice before counting", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      mode: "live",
      analysis: duplicateGenericMilkCartonAnalysis,
    })));
    render(<KcalCueApp initialProviderMode="live" />);
    await user.upload(document.querySelectorAll<HTMLInputElement>('input[type="file"]')[1], pngFile());
    await user.click(screen.getByRole("button", { name: /開始分析/ }));

    expect(await screen.findByRole("heading", { name: "暫未能計算" })).toBeInTheDocument();
    expect(document.querySelector(".food-card")).toHaveTextContent(MERGED_DUPLICATE_MILK_NOTICE);
    expect(screen.getAllByRole("combobox", { name: "食物名稱" })).toHaveLength(1);
    expect(screen.getByRole("button", { name: "全脂牛奶" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "低脂牛奶" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "燕麥奶" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "豆漿" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "其他" })).toBeInTheDocument();

    await user.type(screen.getByLabelText("最少份量"), "250");
    await user.tab();
    expect(screen.getByText(PHOTO_GENERIC_MILK_CONFIRMATION_REASON)).toBeInTheDocument();
    expect(screen.queryByText(/155–160/)).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "全脂牛奶" }));
    expect(await screen.findByText("約 155–160 kcal")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "燕麥奶" })).not.toBeInTheDocument();
    expect(document.querySelector(".food-card")).toHaveTextContent(MERGED_DUPLICATE_MILK_NOTICE);
  });

  it("counts 全脂牛奶 after the photo could not tell it apart from low-fat", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      mode: "live",
      analysis: {
        ...duplicateGenericMilkCartonAnalysis,
        foods: [{
          ...duplicateGenericMilkCartonAnalysis.foods[0],
          uncertaintyReasons: ["未能分辨全脂或低脂"],
        }],
      },
    })));
    render(<KcalCueApp initialProviderMode="live" />);
    await user.upload(document.querySelectorAll<HTMLInputElement>('input[type="file"]')[1], pngFile());
    await user.click(screen.getByRole("button", { name: /開始分析/ }));

    expect(await screen.findByRole("button", { name: "全脂牛奶" })).toBeInTheDocument();
    await user.type(screen.getByLabelText("最少份量"), "250");
    await user.tab();
    expect(screen.getByText(LOW_FAT_MILK_UNCALCULATED_REASON)).toBeInTheDocument();
    expect(screen.queryByText("約 155–160 kcal")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "全脂牛奶" }));
    expect(await screen.findByText("約 155–160 kcal")).toBeInTheDocument();
    expect(screen.queryByText(LOW_FAT_MILK_UNCALCULATED_REASON)).not.toBeInTheDocument();
    expect(screen.queryByText("未能分辨全脂或低脂")).not.toBeInTheDocument();
  });
});

describe("plant milk meal evidence", () => {
  it("drops whole milk when the photo only recorded oat milk at meal level", async () => {
    const provider = new LocalNutritionProvider();
    const drink = oatMilkCartonPhotoAnalysis.foods[0];
    const items = createEditableFoodItems([drink], [provider.resolve(drink)]);
    const draft = {
      ...newDraft(),
      mode: "live" as const,
      analysis: oatMilkCartonPhotoAnalysis,
      items,
      originalItems: items,
    };
    render(<KcalCueApp initialProviderMode="live" initialDraft={draft} />);
    expect(await screen.findByText(PLANT_MILK_CONTRADICTION_REASON)).toBeInTheDocument();
    expect(screen.queryByText(/155–220/)).not.toBeInTheDocument();
  });

  it("uses the meal note for typed 熱牛奶", async () => {
    const view = render(<KcalCueApp initialProviderMode="demo" manual mealNote="" />);
    fireEvent.change(screen.getByRole("combobox", { name: "食物名稱" }), {
      target: { value: "熱牛奶" },
    });
    expect(await screen.findByText(/約 60–95 kcal/)).toBeInTheDocument();
    view.rerender(<KcalCueApp initialProviderMode="demo" manual mealNote="燕麥奶" />);
    expect(await screen.findByText(PLANT_MILK_CONTRADICTION_REASON)).toBeInTheDocument();
    expect(screen.queryByText(/約 60–95 kcal/)).not.toBeInTheDocument();
  });
});

describe("unit conversion memory and lookup deduplication", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function whiteCutChickenMealAnalysis() {
    return {
      analysisStatus: "success" as const,
      foods: [
        {
          displayName: "薑蔥白切雞",
          normalizedName: "poached chicken with ginger scallion",
          identityLevel: "dish" as const,
          portionMin: 300,
          portionMax: 500,
          unit: "g" as const,
          recognitionConfidence: 0.85,
          portionConfidence: 0.7,
          uncertaintyReasons: [],
        },
        {
          displayName: "豉油薑片蘸醬",
          normalizedName: "soy sauce ginger dipping sauce",
          identityLevel: "dish" as const,
          portionMin: 20,
          portionMax: 50,
          unit: "ml" as const,
          recognitionConfidence: 0.8,
          portionConfidence: 0.65,
          uncertaintyReasons: [],
        },
        {
          displayName: "辣椒蔥花配料",
          normalizedName: "chili scallion garnish",
          identityLevel: "ingredient" as const,
          portionMin: 15,
          portionMax: 40,
          unit: "g" as const,
          recognitionConfidence: 0.8,
          portionConfidence: 0.65,
          uncertaintyReasons: [],
        },
        {
          displayName: "白飯",
          normalizedName: "white rice",
          identityLevel: "ingredient" as const,
          portionMin: 280,
          portionMax: 420,
          unit: "g" as const,
          preparationMethod: "煮熟",
          visibleIngredients: ["白米", "水"],
          recognitionConfidence: 0.92,
          portionConfidence: 0.75,
          uncertaintyReasons: [],
        },
      ],
      uncertaintyReasons: [],
      visibleEvidence: ["白切雞飯餐點"],
      estimatedInformation: [],
      unknownInformation: [],
    };
  }

  it("preserves all four 白切雞飯 items across g/ml <-> bowl toggles, avoids 100-150 corruption, and deduplicates repeat lookups", async () => {
    const user = userEvent.setup();
    vi.stubGlobal(
      "URL",
      Object.assign(URL, {
        createObjectURL: vi.fn(() => "blob:chicken-meal"),
        revokeObjectURL: vi.fn(),
      }),
    );
    const provider = new LocalNutritionProvider();
    const analysis = whiteCutChickenMealAnalysis();
    const resolveCalls: number[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/analyze") {
        return Response.json({ mode: "live", analysis });
      }
      const payload = JSON.parse(String(init?.body ?? "{}")) as { foods: typeof analysis.foods };
      resolveCalls.push(payload.foods.length);
      return Response.json({
        matches: payload.foods.map((food) => provider.resolve(food)),
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const onDraftChange = vi.fn();
    render(<KcalCueApp initialProviderMode="live" onDraftChange={onDraftChange} />);
    await user.upload(document.querySelectorAll<HTMLInputElement>('input[type="file"]')[1]!, pngFile());
    await user.click(screen.getByRole("button", { name: /開始分析/ }));

    await waitFor(() => expect(resolveCalls).toHaveLength(1));
    // 白飯 matched locally with white-rice-cooked, so only the 3 unresolved items hit /api/nutrition/resolve
    expect(resolveCalls[0]).toBe(3);
    await waitFor(() => expect(screen.queryByText(/正在補查營養參考/)).not.toBeInTheDocument());

    const unitSelects = screen.getAllByLabelText("單位");
    expect(unitSelects).toHaveLength(4);

    // Switch all 4 items to bowl
    for (const select of unitSelects) {
      await user.selectOptions(select, "bowl");
    }

    const bowlDraft = onDraftChange.mock.lastCall?.[0];
    expect(bowlDraft.items[0]).toMatchObject({ unit: "bowl", portionMin: null, portionMax: null });
    expect(bowlDraft.items[1]).toMatchObject({ unit: "bowl", portionMin: null, portionMax: null });
    expect(bowlDraft.items[2]).toMatchObject({ unit: "bowl", portionMin: null, portionMax: null });
    expect(bowlDraft.items[3]).toMatchObject({ unit: "bowl", portionMin: 1.4, portionMax: 2.1 });
    expect(bowlDraft.unitPortionMemory).toBeDefined();

    // Ensure unitPortionMemory is stripped by mealInputSchema (never enters cloud sync payload)
    const parsedCloudPayload = mealInputSchema.parse({
      ...newDraft(),
      ...bowlDraft,
      mode: "live",
      mutationId: crypto.randomUUID(),
      photoPath: null,
    });
    expect("unitPortionMemory" in parsedCloudPayload).toBe(false);

    // Switch all 4 items back to g / ml / g / g
    await user.selectOptions(unitSelects[0]!, "g");
    await user.selectOptions(unitSelects[1]!, "ml");
    await user.selectOptions(unitSelects[2]!, "g");
    await user.selectOptions(unitSelects[3]!, "g");

    const restoredDraft = onDraftChange.mock.lastCall?.[0];
    expect(restoredDraft.items[0]).toMatchObject({
      unit: "g",
      portionMin: 300,
      portionMax: 500,
      originalPortionMin: 300,
      originalPortionMax: 500,
    });
    expect(restoredDraft.items[1]).toMatchObject({
      unit: "ml",
      portionMin: 20,
      portionMax: 50,
      originalPortionMin: 20,
      originalPortionMax: 50,
    });
    expect(restoredDraft.items[2]).toMatchObject({
      unit: "g",
      portionMin: 15,
      portionMax: 40,
      originalPortionMin: 15,
      originalPortionMax: 40,
    });
    expect(restoredDraft.items[3]).toMatchObject({
      unit: "g",
      portionMin: 280,
      portionMax: 420,
      originalPortionMin: 280,
      originalPortionMax: 420,
    });

    // Returning to the same cleanly resolved effective units reuses session cache without duplicate lookups
    expect(resolveCalls).toHaveLength(1);

    // Preset 普通 after 少 -25% restores original 300-500g baseline
    await user.click(screen.getAllByRole("button", { name: "少 -25%" })[0]!);
    expect(onDraftChange.mock.lastCall?.[0].items[0]).toMatchObject({ portionMin: 225, portionMax: 375 });
    await user.click(screen.getAllByRole("button", { name: "普通" })[0]!);
    expect(onDraftChange.mock.lastCall?.[0].items[0]).toMatchObject({ portionMin: 300, portionMax: 500 });
  });

  it("restores remembered gram portions after draft reopen, while keeping user-cleared and renamed items empty", async () => {
    const user = userEvent.setup();
    const provider = new LocalNutritionProvider();
    const analysis = whiteCutChickenMealAnalysis();
    const originalItems = createEditableFoodItems(
      analysis.foods,
      analysis.foods.map((food) => provider.resolve(food)),
    );
    const chickenOnly = originalItems[0]!;
    const initialDraft = {
      ...newDraft(),
      mode: "live" as const,
      analysis,
      items: [chickenOnly],
      originalItems: [chickenOnly],
    };

    const onDraftChange = vi.fn();
    const firstRender = render(
      <KcalCueApp initialProviderMode="demo" initialDraft={initialDraft} onDraftChange={onDraftChange} />,
    );

    // Switch g -> bowl (unknown), capture persisted draft (including unitPortionMemory), then remount
    await user.selectOptions(screen.getByLabelText("單位"), "bowl");
    const savedDraftFromIdb = {
      ...initialDraft,
      ...onDraftChange.mock.lastCall?.[0],
    };
    expect(savedDraftFromIdb.items[0]).toMatchObject({ unit: "bowl", portionMin: null, portionMax: null });
    firstRender.unmount();

    const onRestoredChange = vi.fn();
    const secondRender = render(
      <KcalCueApp initialProviderMode="demo" initialDraft={savedDraftFromIdb} onDraftChange={onRestoredChange} />,
    );
    await user.selectOptions(screen.getByLabelText("單位"), "g");
    expect(onRestoredChange.mock.lastCall?.[0].items[0]).toMatchObject({
      unit: "g",
      portionMin: 300,
      portionMax: 500,
    });

    // User explicitly clears portion -> switching units must never resurrect 300-500g
    const minInput = screen.getByLabelText("最少份量");
    await user.clear(minInput);
    await user.tab();
    expect(onRestoredChange.mock.lastCall?.[0].items[0]).toMatchObject({
      portionMin: null,
      portionMax: null,
    });
    await user.selectOptions(screen.getByLabelText("單位"), "bowl");
    await user.selectOptions(screen.getByLabelText("單位"), "g");
    expect(onRestoredChange.mock.lastCall?.[0].items[0]).toMatchObject({
      unit: "g",
      portionMin: null,
      portionMax: null,
    });
    secondRender.unmount();

    // Rename after unconvertible switch clears memory so switching back never resurrects old food's portion
    const onRenameChange = vi.fn();
    render(
      <KcalCueApp initialProviderMode="demo" initialDraft={savedDraftFromIdb} onDraftChange={onRenameChange} />,
    );
    const nameInput = screen.getByRole("combobox", { name: "食物名稱" });
    await user.clear(nameInput);
    await user.type(nameInput, "香蕉");
    await user.selectOptions(screen.getByLabelText("單位"), "g");
    expect(onRenameChange.mock.lastCall?.[0].items[0]).toMatchObject({
      displayName: "香蕉",
      unit: "g",
      portionMin: null,
      portionMax: null,
    });
  });

  it("allows first lookup on a different unit after a gram miss and retries after transient failures", async () => {
    const user = userEvent.setup();
    vi.stubGlobal(
      "URL",
      Object.assign(URL, {
        createObjectURL: vi.fn(() => "blob:cross-unit"),
        revokeObjectURL: vi.fn(),
      }),
    );
    const provider = new LocalNutritionProvider();
    const ambiguousChickenAnalysis = {
      analysisStatus: "success" as const,
      foods: [
        {
          displayName: "烤雞",
          normalizedName: "roasted chicken",
          identityLevel: "ingredient" as const,
          portionMin: 180,
          portionMax: 240,
          unit: "g" as const,
          recognitionConfidence: 0.85,
          portionConfidence: 0.7,
          uncertaintyReasons: [],
        },
      ],
      uncertaintyReasons: [],
      visibleEvidence: ["烤雞"],
      estimatedInformation: [],
      unknownInformation: [],
    };
    expect(provider.resolve(ambiguousChickenAnalysis.foods[0]!).coverageReason).toBe("AMBIGUOUS_MATCH");
    const requestedUnits: string[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/analyze") {
        return Response.json({ mode: "live", analysis: ambiguousChickenAnalysis });
      }
      const payload = JSON.parse(String(init?.body ?? "{}")) as {
        foods: typeof ambiguousChickenAnalysis.foods;
      };
      requestedUnits.push(...payload.foods.map((food) => food.unit));
      return Response.json({
        matches: payload.foods.map((food) => provider.resolve(food)),
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const first = render(<KcalCueApp initialProviderMode="live" />);
    await user.upload(document.querySelectorAll<HTMLInputElement>('input[type="file"]')[1]!, pngFile());
    await user.click(screen.getByRole("button", { name: /開始分析/ }));
    await waitFor(() => expect(requestedUnits).toEqual(["g"]));
    await waitFor(() => expect(screen.queryByText(/正在補查營養參考/)).not.toBeInTheDocument());

    // Switch g -> bowl (unknown) and enter a bowl portion: first bowl lookup must NOT be blocked by the g AMBIGUOUS_MATCH miss
    await user.selectOptions(screen.getByLabelText("單位"), "bowl");
    const minInput = screen.getByLabelText("最少份量");
    await user.type(minInput, "1");
    await user.tab();
    await waitFor(() => expect(requestedUnits).toEqual(["g", "bowl"]));
    await waitFor(() => expect(screen.queryByText(/正在補查營養參考/)).not.toBeInTheDocument());

    // Switching back to g and then bowl reuses each unit's clean session cache
    await user.selectOptions(screen.getByLabelText("單位"), "g");
    await user.selectOptions(screen.getByLabelText("單位"), "bowl");
    expect(requestedUnits).toEqual(["g", "bowl"]);
    first.unmount();

    // Transient warning failure on g must never be cached as a definitive miss
    const retryUnits: string[] = [];
    let resolveCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === "/api/analyze") {
          return Response.json({ mode: "live", analysis: ambiguousChickenAnalysis });
        }
        resolveCount += 1;
        const payload = JSON.parse(String(init?.body ?? "{}")) as {
          foods: typeof ambiguousChickenAnalysis.foods;
        };
        retryUnits.push(...payload.foods.map((food) => food.unit));
        return Response.json({
          matches: payload.foods.map((food) => provider.resolve(food)),
          ...(resolveCount === 1 ? { warnings: [{ index: 0, code: "rate_limited" }] } : {}),
        });
      }),
    );

    render(<KcalCueApp initialProviderMode="live" />);
    await user.upload(document.querySelectorAll<HTMLInputElement>('input[type="file"]')[1]!, pngFile());
    await user.click(screen.getByRole("button", { name: /開始分析/ }));
    await waitFor(() => expect(retryUnits).toEqual(["g"]));
    await waitFor(() => expect(screen.queryByText(/正在補查營養參考/)).not.toBeInTheDocument());

    await user.selectOptions(screen.getByLabelText("單位"), "bowl");
    await user.selectOptions(screen.getByLabelText("單位"), "g");
    await waitFor(() => expect(retryUnits).toEqual(["g", "g"]));
  });

  it("does not create a negative cache from unresolved matches on saved meals or restored drafts", async () => {
    const user = userEvent.setup();
    const provider = new LocalNutritionProvider();
    const analysis = whiteCutChickenMealAnalysis();
    const chickenOnly = createEditableFoodItems(
      [analysis.foods[0]!],
      [provider.resolve(analysis.foods[0]!)],
    )[0]!;

    const savedMealUnits: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const payload = JSON.parse(String(init?.body ?? "{}")) as {
          foods: Array<{ unit: string }>;
        };
        savedMealUnits.push(...payload.foods.map((food) => food.unit));
        return Response.json({
          matches: payload.foods.map(() => provider.resolve(analysis.foods[0]!)),
        });
      }),
    );

    // 1. Saved meal (version > 0) with unresolved nutritionMatch must still allow server lookup
    const savedDraft = {
      ...newDraft(),
      version: 2,
      mode: "live" as const,
      analysis,
      items: [chickenOnly],
      originalItems: [chickenOnly],
    };
    const savedView = render(<KcalCueApp initialProviderMode="live" initialDraft={savedDraft} />);
    await user.selectOptions(screen.getByLabelText("單位"), "bowl");
    await user.selectOptions(screen.getByLabelText("單位"), "g");
    await waitFor(() => expect(savedMealUnits).toEqual(["g"]));
    savedView.unmount();

    // 2. Restored draft with matching originalEnrichmentContext and unresolved edited item must still allow server lookup
    const restoredDraftUnits: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const payload = JSON.parse(String(init?.body ?? "{}")) as {
          foods: Array<{ unit: string }>;
        };
        restoredDraftUnits.push(...payload.foods.map((food) => food.unit));
        return Response.json({
          matches: payload.foods.map(() => provider.resolve(analysis.foods[0]!)),
        });
      }),
    );
    const matchingContext = enrichmentContextKey(mealPlantMilkContext({ analysis, mealNote: null }));
    const editedChicken = {
      ...chickenOnly,
      displayName: "手撕雞",
      normalizedName: "shredded chicken",
      nutritionMatch: provider.resolve({
        ...analysis.foods[0]!,
        displayName: "手撕雞",
        normalizedName: "shredded chicken",
      }),
    };
    const restoredDraft = {
      ...newDraft(),
      version: 0,
      mode: "live" as const,
      analysis,
      items: [editedChicken],
      originalItems: [chickenOnly],
      originalEnrichmentContext: matchingContext,
    };
    render(<KcalCueApp initialProviderMode="live" initialDraft={restoredDraft} />);
    await user.selectOptions(screen.getByLabelText("單位"), "bowl");
    await user.selectOptions(screen.getByLabelText("單位"), "g");
    await waitFor(() => expect(restoredDraftUnits).toEqual(["g"]));
  });

  it("renders main#main-content, h1, and list.trust-row when standalone, and omits main/h1 when embedded", () => {
    const { container, rerender } = render(<KcalCueApp initialProviderMode="demo" />);

    expect(container.querySelectorAll("main")).toHaveLength(1);
    expect(container.querySelector("main#main-content")).toHaveAttribute("tabindex", "-1");
    expect(container.querySelectorAll("h1")).toHaveLength(1);
    const trustList = screen.getByRole("list", { name: "產品特點" });
    expect(trustList.tagName).toBe("UL");
    expect(within(trustList).getAllByRole("listitem")).toHaveLength(3);

    rerender(<KcalCueApp initialProviderMode="demo" onExit={() => {}} />);

    expect(container.querySelectorAll("main")).toHaveLength(0);
    expect(container.querySelector("#main-content")).toBeNull();
    expect(container.querySelectorAll("h1")).toHaveLength(0);
    expect(container.querySelector(".hero-copy h2")).toBeInTheDocument();
  });
});
