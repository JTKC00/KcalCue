// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createEditableFoodItems } from "@/lib/domain/editable-meal";
import { foodEstimateSchema } from "@/lib/domain/food-analysis";
import { demoFoodAnalysis } from "@/lib/providers/food-vision/demo";
import { LocalNutritionProvider } from "@/lib/nutrition/local-provider";
import { newDraft, type MealRecord } from "@/lib/meals/types";
const fixture = vi.hoisted(() => ({
  callback: null as null | ((user: { uid: string; email: string }) => void),
  list: vi.fn(),
  save: vi.fn(),
  write: vi.fn(),
  preparePhoto: vi.fn(),
  sync: vi.fn(),
  syncedAt: {} as Record<string, string | null>,
  cachedSyncedAt: null as string | null,
  cachedDraft: null as MealRecord | null,
  uid: "a",
}));
vi.mock("@/lib/firebase/client", () => ({
  cloudConfigured: () => true,
  hasEmailLink: () => false,
  signOut: vi.fn(),
  firebaseAuth: () => ({ currentUser: { uid: fixture.uid } }),
  onAuthStateChanged: (_auth: unknown, callback: typeof fixture.callback) => {
    fixture.callback = callback;
    return () => {};
  },
}));
vi.mock("@/lib/meals/repository", () => ({
  RepositoryError: class extends Error {},
  MealRepository: class {
    list = fixture.list;
    save = fixture.save;
    state = async (uid: string) => ({
      remote: await fixture.list(uid),
      jobs: [],
      syncedAt: fixture.syncedAt[uid] ?? null,
    });
    sync = fixture.sync;
  },
}));
vi.mock("@/lib/meals/cache", () => ({
  draftTabId: () => "test-tab",
  prepareDraftTabId: async () => "test-tab",
  localMeals: {
    read: async () => ({
      records: [],
      draft: fixture.cachedDraft,
      syncedAt: fixture.cachedSyncedAt,
    }),
    write: fixture.write,
    writeSnapshot: async () => {},
    clear: async () => {},
    listDrafts: async () => [],
    restoreDraft: vi.fn(),
  },
}));
vi.mock("@/lib/meals/photo", async (original) => ({
  ...(await original<typeof import("@/lib/meals/photo")>()),
  preparePhoto: fixture.preparePhoto,
}));
vi.mock("./kcalcue-app", () => ({
  KcalCueApp: ({
    onPhotoSelected,
    manual,
    embedded,
  }: {
    onPhotoSelected: (file: File) => void;
    manual?: boolean;
    embedded?: boolean;
  }) => (
    <div
      data-testid="mock-kcalcue-app"
      data-manual={manual ? "true" : "false"}
      data-embedded={embedded ? "true" : "false"}
    >
      <button
        type="button"
        onClick={() => onPhotoSelected(new File(["photo"], "meal.jpg"))}
      >
        選擇測試照片
      </button>
    </div>
  ),
}));
vi.mock("./pwa-controls", () => ({
  PwaControls: ({
    visible,
    asLandmark,
  }: {
    visible: boolean;
    asLandmark?: boolean;
  }) =>
    visible ? (
      <section
        data-testid="mock-pwa-controls"
        data-as-landmark={asLandmark ? "true" : "false"}
      >
        <h2>安裝 KcalCue</h2>
      </section>
    ) : null,
}));
vi.mock("./firebase-account", () => ({ Account: () => null }));
import { MealJournal } from "./meal-journal";
import { PhotoPreparationError } from "@/lib/meals/photo";
beforeEach(() => {
  fixture.list.mockReset();
  fixture.save.mockReset();
  fixture.write.mockReset();
  fixture.preparePhoto.mockReset();
  fixture.sync.mockReset();
  fixture.syncedAt = {};
  fixture.cachedSyncedAt = null;
  fixture.cachedDraft = null;
  fixture.uid = "a";
  localStorage.clear();
  window.history.replaceState(null, "", "#today");
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    value: false,
  });
});
afterEach(cleanup);

it("makes AI photo entry the primary action while keeping manual journal entry available", async () => {
  fixture.list.mockResolvedValue([]);
  fixture.syncedAt.a = "2026-10-07T00:00:00.000Z";
  render(<MealJournal initialProviderMode="live" />);
  await act(async () =>
    fixture.callback!({ uid: "a", email: "a@example.com" })
  );

  const manualButton = screen.getByRole("button", { name: /^手動記餐/ });
  const aiButton = screen.getByRole("button", { name: /^AI 相片辨識/ });
  expect(aiButton).toHaveClass("button-primary");
  expect(manualButton).toHaveClass("button-secondary");

  fireEvent.click(manualButton);
  expect(await screen.findByTestId("mock-kcalcue-app")).toHaveAttribute(
    "data-manual",
    "true"
  );
  expect(screen.getByLabelText("餐點備註（選填）")).toBeVisible();
});

it("counts normalized journal-note code points and blocks values above 500", async () => {
  fixture.list.mockResolvedValue([]);
  fixture.cachedDraft = {
    ...newDraft(),
    userId: "a",
    updatedAt: "2026-10-07T00:00:00.000Z",
    mutationId: crypto.randomUUID(),
    items: createEditableFoodItems(demoFoodAnalysis.foods),
  } as MealRecord;
  render(<MealJournal initialProviderMode="live" />);
  await act(async () =>
    fixture.callback!({ uid: "a", email: "a@example.com" })
  );
  fireEvent.click(await screen.findByRole("button", { name: "繼續草稿" }));

  const main = screen.getByRole("main");
  const note = screen.getByLabelText("餐點備註（選填）");
  await act(async () => {
    fireEvent.change(note, {
      target: { value: "  " + "🧸".repeat(500) + "  " },
    });
  });
  expect(screen.getByText("500/500")).toBeVisible();
  expect(within(main).queryByRole("alert")).not.toBeInTheDocument();

  await act(async () => {
    fireEvent.change(note, { target: { value: "🧸".repeat(501) } });
  });
  expect(screen.getByText("501/500")).toBeVisible();
  expect(within(main).getByRole("alert")).toHaveTextContent(
    "已超出 500 個字元"
  );
  expect(screen.getByRole("button", { name: "離線儲存餐點" })).toBeDisabled();
});

it("starts manual entry from the History primary action too", async () => {
  fixture.list.mockResolvedValue([]);
  fixture.syncedAt.a = "2026-10-07T00:00:00.000Z";
  render(<MealJournal initialProviderMode="live" />);
  await act(async () =>
    fixture.callback!({ uid: "a", email: "a@example.com" })
  );
  fireEvent.click(screen.getByRole("button", { name: "歷史" }));
  fireEvent.click(screen.getByRole("button", { name: /^手動記餐/ }));
  expect(await screen.findByTestId("mock-kcalcue-app")).toHaveAttribute(
    "data-manual",
    "true"
  );
});

it("opens a legacy meal without a journal note as a blank optional field", async () => {
  const item = createEditableFoodItems([demoFoodAnalysis.foods[0]])[0];
  const legacy: MealRecord = {
    ...newDraft(),
    userId: "a",
    version: 1,
    mutationId: crypto.randomUUID(),
    updatedAt: "2026-10-07T00:00:00.000Z",
    items: [{ ...item, displayName: "舊餐點" }],
  };
  delete (legacy as Partial<MealRecord>).journalNote;
  fixture.list.mockResolvedValue([legacy]);

  render(<MealJournal initialProviderMode="live" />);
  await act(async () =>
    fixture.callback!({ uid: "a", email: "a@example.com" })
  );
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "查看／修正" }));
  });
  expect(screen.getByLabelText("餐點備註（選填）")).toHaveValue("");
});

it("renders saved journal notes as plain text with line breaks rather than HTML", async () => {
  const item = createEditableFoodItems([demoFoodAnalysis.foods[0]])[0];
  const record: MealRecord = {
    ...newDraft(),
    userId: "a",
    version: 1,
    mutationId: crypto.randomUUID(),
    updatedAt: "2026-10-07T00:00:00.000Z",
    items: [{ ...item, displayName: "午餐" }],
    journalNote: "<b>雞皮冇食</b>\n醬汁另上",
  };
  fixture.list.mockResolvedValue([record]);
  render(<MealJournal initialProviderMode="live" />);
  await act(async () =>
    fixture.callback!({ uid: "a", email: "a@example.com" })
  );

  const note = screen.getByText((content) =>
    content.includes("<b>雞皮冇食</b>")
  );
  const box = note.closest(".meal-journal-note");
  expect(box).not.toBeNull();
  expect(box).toHaveTextContent("<b>雞皮冇食</b>");
  expect(box).toHaveTextContent("醬汁另上");
  expect(box?.querySelector("b")).toBeNull();
});
it("offers a lower-resolution image instead of futile retry after a pixel-limit rejection", async () => {
  fixture.list.mockResolvedValue([]);
  fixture.preparePhoto.mockRejectedValue(
    new PhotoPreparationError("image_dimensions_too_large")
  );
  render(<MealJournal initialProviderMode="live" />);
  await act(async () =>
    fixture.callback!({ uid: "a", email: "a@example.com" })
  );
  fireEvent.click(screen.getByRole("button", { name: /^AI 相片辨識/ }));
  fireEvent.click(screen.getByRole("button", { name: "選擇測試照片" }));

  expect(await screen.findByText(/圖片像素超過 4000 萬/)).toBeVisible();
  expect(
    screen.queryByRole("button", { name: "重試照片處理" })
  ).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "移除草稿圖片" })).toBeVisible();
});

it("still offers retry for a transient photo preparation failure", async () => {
  fixture.list.mockResolvedValue([]);
  fixture.preparePhoto.mockRejectedValue(
    new PhotoPreparationError("photo_failed")
  );
  render(<MealJournal initialProviderMode="live" />);
  await act(async () =>
    fixture.callback!({ uid: "a", email: "a@example.com" })
  );
  fireEvent.click(screen.getByRole("button", { name: /^AI 相片辨識/ }));
  fireEvent.click(screen.getByRole("button", { name: "選擇測試照片" }));

  expect(await screen.findByText(/照片壓縮未完成/)).toBeVisible();
  expect(screen.getByRole("button", { name: "重試照片處理" })).toBeVisible();
});

it("shows a delayed retry when photo preparation is rate limited", async () => {
  fixture.list.mockResolvedValue([]);
  fixture.preparePhoto.mockRejectedValue(
    new PhotoPreparationError("photo_rate_limited")
  );
  render(<MealJournal initialProviderMode="live" />);
  await act(async () =>
    fixture.callback!({ uid: "a", email: "a@example.com" })
  );
  fireEvent.click(screen.getByRole("button", { name: /^AI 相片辨識/ }));
  fireEvent.click(screen.getByRole("button", { name: "選擇測試照片" }));

  expect(
    await screen.findByText(/照片處理稍忙，請約 10 秒後重試/)
  ).toBeVisible();
  expect(screen.getByRole("button", { name: "重試照片處理" })).toBeVisible();
});

it("does not retain the previous draft photo when a valid replacement fails preparation", async () => {
  fixture.list.mockResolvedValue([]);
  const previous = new Blob(["previous photo"], { type: "image/jpeg" });
  fixture.preparePhoto
    .mockResolvedValueOnce(previous)
    .mockRejectedValueOnce(new PhotoPreparationError("photo_failed"));
  render(<MealJournal initialProviderMode="live" />);
  await act(async () =>
    fixture.callback!({ uid: "a", email: "a@example.com" })
  );
  fireEvent.click(screen.getByRole("button", { name: /^AI 相片辨識/ }));
  fireEvent.click(screen.getByRole("button", { name: "選擇測試照片" }));
  await waitFor(() =>
    expect(
      fixture.write.mock.calls.some(
        ([, state]) => state.draft?.photo === previous
      )
    ).toBe(true)
  );

  fireEvent.click(screen.getByRole("button", { name: "選擇測試照片" }));
  expect(await screen.findByText(/照片壓縮未完成/)).toBeVisible();
  await waitFor(() =>
    expect(fixture.write.mock.lastCall?.[1]?.draft?.photo).toBeUndefined()
  );
});
it("clears the pixel-limit notice after selecting a smaller photo", async () => {
  fixture.list.mockResolvedValue([]);
  fixture.preparePhoto
    .mockRejectedValueOnce(
      new PhotoPreparationError("image_dimensions_too_large")
    )
    .mockResolvedValueOnce(new Blob(["compressed"], { type: "image/jpeg" }));
  render(<MealJournal initialProviderMode="live" />);
  await act(async () =>
    fixture.callback!({ uid: "a", email: "a@example.com" })
  );
  fireEvent.click(screen.getByRole("button", { name: /^AI 相片辨識/ }));
  fireEvent.click(screen.getByRole("button", { name: "選擇測試照片" }));
  expect(await screen.findByText(/圖片像素超過 4000 萬/)).toBeVisible();

  fireEvent.click(screen.getByRole("button", { name: "選擇測試照片" }));
  await waitFor(() => expect(fixture.preparePhoto).toHaveBeenCalledTimes(2));
  await waitFor(() =>
    expect(screen.queryByText(/圖片像素超過 4000 萬/)).not.toBeInTheDocument()
  );
  expect(
    screen.queryByRole("button", { name: "重試照片處理" })
  ).not.toBeInTheDocument();
});
it("keeps the saved AI recognition separate from corrected History values", async () => {
  const original = createEditableFoodItems([demoFoodAnalysis.foods[0]])[0];
  const corrected: MealRecord = {
    ...newDraft(),
    userId: "a",
    mode: "live",
    analysis: { ...demoFoodAnalysis, foods: [demoFoodAnalysis.foods[0]] },
    originalItems: [original],
    items: [
      {
        ...original,
        displayName: "自訂魚飯",
        portionMin: 250,
        portionMax: 300,
      },
    ],
    calorieCorrection: { kcal: 500, source: "user" },
    updatedAt: new Date().toISOString(),
    mutationId: crypto.randomUUID(),
  };
  // Older records can retain analysis without the later originalItems snapshot.
  delete (corrected as Partial<MealRecord>).originalItems;
  fixture.list.mockResolvedValue([corrected]);
  render(<MealJournal initialProviderMode="live" />);
  await act(async () =>
    fixture.callback!({ uid: "a", email: "a@example.com" })
  );
  fireEvent.click(screen.getByRole("button", { name: "歷史" }));

  const meal = screen.getByRole("article");
  expect(within(meal).getByRole("heading", { name: "自訂魚飯" })).toBeVisible();
  expect(meal).toHaveTextContent("目前記錄");
  expect(meal).toHaveTextContent("手動記錄：500 kcal");
  const originalDetails = within(meal)
    .getByText("查看原始 AI 辨識")
    .closest("details");
  expect(originalDetails).not.toBeNull();
  fireEvent.click(within(meal).getByText("查看原始 AI 辨識"));
  expect(originalDetails).toHaveAttribute("open");
  expect(originalDetails).toHaveTextContent("白飯：約 150–200 克 (g)");
  expect(originalDetails).toHaveTextContent("當時未能確認");
  expect(originalDetails).not.toHaveTextContent("500 kcal");
  expect(originalDetails).not.toHaveTextContent("自訂魚飯");
});

it("does not present manual food or missing legacy analysis as AI output", async () => {
  const item = createEditableFoodItems([demoFoodAnalysis.foods[0]])[0];
  const record = (mode: MealRecord["mode"], name: string): MealRecord => ({
    ...newDraft(),
    id: crypto.randomUUID(),
    userId: "a",
    mode,
    analysis: null,
    originalItems: [],
    items: [{ ...item, displayName: name }],
    updatedAt: new Date().toISOString(),
    mutationId: crypto.randomUUID(),
  });
  const legacy = record("live", "舊餐點");
  delete (legacy as Partial<MealRecord>).analysis;
  delete (legacy as Partial<MealRecord>).originalItems;
  const malformed = record("live", "異常舊餐點");
  malformed.analysis = {} as MealRecord["analysis"];
  fixture.list.mockResolvedValue([
    record("manual", "手動早餐"),
    legacy,
    malformed,
  ]);
  render(<MealJournal initialProviderMode="live" />);
  await act(async () =>
    fixture.callback!({ uid: "a", email: "a@example.com" })
  );
  fireEvent.click(screen.getByRole("button", { name: "歷史" }));

  const manual = screen
    .getByRole("heading", { name: "手動早餐" })
    .closest("article");
  const legacyArticle = screen
    .getByRole("heading", { name: "舊餐點" })
    .closest("article");
  const malformedArticle = screen
    .getByRole("heading", { name: "異常舊餐點" })
    .closest("article");
  expect(manual).not.toBeNull();
  expect(legacyArticle).not.toBeNull();
  expect(malformedArticle).not.toBeNull();
  expect(within(manual!).queryByText(/AI 辨識/)).not.toBeInTheDocument();
  fireEvent.click(within(legacyArticle!).getByText("原始 AI 辨識未保存"));
  expect(legacyArticle).toHaveTextContent("這筆舊紀錄沒有可核實的原始 AI 分析");
  fireEvent.click(within(malformedArticle!).getByText("原始 AI 辨識未保存"));
  expect(malformedArticle).toHaveTextContent(
    "這筆舊紀錄沒有可核實的原始 AI 分析"
  );
  expect(malformedArticle).not.toHaveTextContent("undefined");
});
it("shows an explicit zero-meal summary without treating missing intake as zero kcal", async () => {
  fixture.list.mockResolvedValue([]);
  fixture.syncedAt.a = "2026-09-27T12:00:00.000Z";
  render(<MealJournal initialProviderMode="demo" />);
  await act(async () => {
    fixture.callback!({ uid: "a", email: "a@example.com" });
  });
  const summary = await screen.findByLabelText("今日摘要");
  expect(summary).toHaveTextContent("今日餐數0餐");
  expect(summary).toHaveTextContent("卡路里未記錄未知不代表零");
});

it("does not present an unverified first cloud load as zero meals or empty history", async () => {
  fixture.list.mockResolvedValue([]);
  fixture.cachedSyncedAt = "2026-09-26T12:00:00.000Z";
  render(<MealJournal initialProviderMode="demo" />);
  await act(async () =>
    fixture.callback!({ uid: "a", email: "a@example.com" })
  );
  expect(
    await screen.findByRole("heading", { name: "尚未確認今日記錄" })
  ).toBeVisible();
  expect(screen.queryByLabelText("今日摘要")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "歷史" }));
  expect(
    screen.getByRole("heading", { name: "尚未確認歷史記錄" })
  ).toBeVisible();
  expect(
    screen.queryByRole("heading", { name: "未有餐點記錄" })
  ).not.toBeInTheDocument();
});

it("keeps the cloud list unverified after a failed first request, then shows zero after a successful empty read", async () => {
  fixture.list.mockResolvedValue([]);
  Object.defineProperty(navigator, "onLine", { value: true });
  fixture.sync.mockRejectedValueOnce(new TypeError("network failed"));
  render(<MealJournal initialProviderMode="demo" />);
  await act(async () =>
    fixture.callback!({ uid: "a", email: "a@example.com" })
  );
  expect(
    await screen.findByRole("heading", { name: "尚未確認今日記錄" })
  ).toBeVisible();
  expect(screen.queryByLabelText("今日摘要")).not.toBeInTheDocument();
  fixture.sync.mockImplementation(async (uid: string) => {
    fixture.syncedAt[uid] = "2026-09-27T12:00:00.000Z";
  });
  act(() => window.dispatchEvent(new Event("kcalcue-sync")));
  await waitFor(() =>
    expect(screen.getByLabelText("今日摘要")).toHaveTextContent("今日餐數0餐")
  );
  expect(
    screen.queryByRole("heading", { name: "尚未確認今日記錄" })
  ).not.toBeInTheDocument();
});

it("does not reuse a previous account's confirmed empty state after switching accounts", async () => {
  fixture.list.mockResolvedValue([]);
  fixture.syncedAt.a = "2026-09-27T12:00:00.000Z";
  render(<MealJournal initialProviderMode="demo" />);
  await act(async () =>
    fixture.callback!({ uid: "a", email: "a@example.com" })
  );
  expect(await screen.findByLabelText("今日摘要")).toHaveTextContent(
    "今日餐數0餐"
  );
  fixture.uid = "b";
  await act(async () =>
    fixture.callback!({ uid: "b", email: "b@example.com" })
  );
  expect(
    await screen.findByRole("heading", { name: "尚未確認今日記錄" })
  ).toBeVisible();
  expect(screen.queryByLabelText("今日摘要")).not.toBeInTheDocument();
});

it("keeps local meals visible while making the missing cloud snapshot explicit", async () => {
  const item = createEditableFoodItems([demoFoodAnalysis.foods[0]])[0];
  fixture.list.mockResolvedValue([
    {
      ...newDraft(),
      userId: "a",
      mode: "manual",
      items: [{ ...item, displayName: "本機早餐" }],
      calorieCorrection: { kcal: 400, source: "user" },
      updatedAt: new Date().toISOString(),
      mutationId: crypto.randomUUID(),
    } satisfies MealRecord,
  ]);
  render(<MealJournal initialProviderMode="demo" />);
  await act(async () =>
    fixture.callback!({ uid: "a", email: "a@example.com" })
  );
  expect(
    await screen.findByRole("heading", { name: "本機早餐" })
  ).toBeVisible();
  expect(
    screen.getByText("雲端記錄尚未確認；以下只顯示本機已知餐點。")
  ).toBeVisible();
  expect(screen.getByLabelText("今日摘要")).toHaveTextContent("今日餐數1餐");
  expect(
    screen.queryByRole("heading", { name: "尚未確認今日記錄" })
  ).not.toBeInTheDocument();
});

it("keeps Today meal count and kcal aligned as records change", async () => {
  fixture.syncedAt.a = "2026-09-27T12:00:00.000Z";
  const item = createEditableFoodItems([demoFoodAnalysis.foods[0]])[0];
  const record = (kcal: number): MealRecord => ({
    ...newDraft(),
    id: crypto.randomUUID(),
    userId: "a",
    mode: "manual",
    items: [item],
    calorieCorrection: { kcal, source: "user" },
    updatedAt: new Date().toISOString(),
    mutationId: crypto.randomUUID(),
  });
  const first = record(400),
    second = record(600);
  fixture.list.mockResolvedValue([first, second]);
  render(<MealJournal initialProviderMode="demo" />);
  await act(async () =>
    fixture.callback!({ uid: "a", email: "a@example.com" })
  );
  const summary = await screen.findByLabelText("今日摘要");
  await waitFor(() => expect(summary).toHaveTextContent("今日餐數2餐"));
  expect(summary).toHaveTextContent("卡路里1000kcal");

  fixture.list.mockResolvedValue([first]);
  act(() => window.dispatchEvent(new Event("kcalcue-sync")));
  await waitFor(() => expect(summary).toHaveTextContent("今日餐數1餐"));
  expect(summary).toHaveTextContent("卡路里400kcal");

  fixture.list.mockResolvedValue([]);
  act(() => window.dispatchEvent(new Event("kcalcue-sync")));
  await waitFor(() =>
    expect(screen.getByLabelText("今日摘要")).toHaveTextContent("今日餐數0餐")
  );
  expect(screen.getByLabelText("今日摘要")).toHaveTextContent(
    "卡路里未記錄未知不代表零"
  );
});

it("groups Today meals by breakfast, lunch, dinner and snack without changing the daily total", async () => {
  const item = createEditableFoodItems([demoFoodAnalysis.foods[0]])[0];
  const record = (
    mealType: MealRecord["mealType"],
    name: string,
    time: string,
    kcal: number
  ): MealRecord => ({
    ...newDraft(),
    id: crypto.randomUUID(),
    userId: "a",
    mode: "manual",
    mealType,
    time,
    items: [{ ...item, displayName: name }],
    calorieCorrection: { kcal, source: "user" },
    updatedAt: new Date().toISOString(),
    mutationId: crypto.randomUUID(),
  });
  fixture.list.mockResolvedValue([
    record("dinner", "晚餐測試", "12:00", 600),
    record("breakfast", "早餐測試", "19:00", 400),
  ]);
  render(<MealJournal initialProviderMode="demo" />);
  await act(async () =>
    fixture.callback!({ uid: "a", email: "a@example.com" })
  );

  const summary = await screen.findByLabelText("今日摘要");
  await waitFor(() => expect(summary).toHaveTextContent("今日餐數2餐"));
  expect(summary).toHaveTextContent("卡路里1000kcal");
  const groups = ["早餐", "午餐", "晚餐", "小食"].map((name) =>
    screen.getByRole("region", { name })
  );
  expect(
    groups[0].compareDocumentPosition(groups[1]) &
      Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy();
  expect(
    groups[1].compareDocumentPosition(groups[2]) &
      Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy();
  expect(
    groups[2].compareDocumentPosition(groups[3]) &
      Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy();
  expect(
    within(groups[0]).getByRole("heading", { name: "早餐測試" })
  ).toBeVisible();
  expect(
    within(groups[2]).getByRole("heading", { name: "晚餐測試" })
  ).toBeVisible();
  expect(within(groups[1]).getByText("未有記錄")).toBeVisible();
  expect(within(groups[3]).getByText("未有記錄")).toBeVisible();
});

it("labels an insufficient meal unknown while counting its known item in Today partial summary", async () => {
  const known = createEditableFoodItems([demoFoodAnalysis.foods[0]])[0];
  const match = new LocalNutritionProvider().resolve(
    foodEstimateSchema.parse(known)
  );
  const unknown = {
    ...known,
    id: "unresolved",
    displayName: "未知食物",
    normalizedName: "unknown food",
    nutritionMatch: { ...match, profile: null, includedInTotal: false },
  };
  const incomplete: MealRecord = {
    ...newDraft(),
    userId: "a",
    mode: "manual",
    items: [known, unknown],
    updatedAt: new Date().toISOString(),
    mutationId: crypto.randomUUID(),
  };
  fixture.list.mockResolvedValue([incomplete]);
  render(<MealJournal initialProviderMode="demo" />);
  await act(async () => {
    fixture.callback!({ uid: "a", email: "a@example.com" });
  });
  expect(
    await screen.findByText("整餐卡路里未知；詳情可查看已知食物估算")
  ).toBeInTheDocument();
  const summary = document.querySelector(".day-summary");
  expect(summary).toHaveTextContent("已知部分卡路里195–260kcal");
  expect(summary).toHaveTextContent(
    "以上並非全日總數：1 餐未完整計入，尚有 1 項食物未能計算，未知不代表零。"
  );
  expect(summary).toHaveTextContent(
    "營養素部分估算：只計入 1／2 項食物（尚有 1 項未能計算）"
  );
});

it("includes known items from an insufficient second meal alongside a complete first meal in Today summary", async () => {
  const provider = new LocalNutritionProvider();
  const rice = createEditableFoodItems([demoFoodAnalysis.foods[0]])[0];
  const icedMilkTea = createEditableFoodItems([
    {
      displayName: "凍奶茶",
      normalizedName: "iced hong kong milk tea",
      identityLevel: "dish",
      portionMin: 300,
      portionMax: 350,
      unit: "ml",
      recognitionConfidence: 0.8,
      portionConfidence: 0.7,
      uncertaintyReasons: [],
    },
  ])[0];
  const teaMatch = provider.resolve(foodEstimateSchema.parse(icedMilkTea));
  const unknownDish = {
    ...rice,
    id: "unknown-dish",
    displayName: "神秘特餐",
    normalizedName: "mystery dish",
    nutritionMatch: { ...teaMatch, profile: null, includedInTotal: false },
  };
  const meal1: MealRecord = {
    ...newDraft(),
    id: "meal-1",
    mealType: "breakfast",
    userId: "a",
    mode: "manual",
    items: [rice],
    updatedAt: new Date().toISOString(),
    mutationId: crypto.randomUUID(),
  };
  const meal2: MealRecord = {
    ...newDraft(),
    id: "meal-2",
    mealType: "lunch",
    userId: "a",
    mode: "manual",
    items: [{ ...icedMilkTea, nutritionMatch: teaMatch }, unknownDish],
    updatedAt: new Date().toISOString(),
    mutationId: crypto.randomUUID(),
  };
  fixture.list.mockResolvedValue([meal1, meal2]);
  render(<MealJournal initialProviderMode="demo" />);
  await act(async () => {
    fixture.callback!({ uid: "a", email: "a@example.com" });
  });
  expect(
    await screen.findByText("整餐卡路里未知；詳情可查看已知食物估算")
  ).toBeInTheDocument();
  const summary = document.querySelector(".day-summary");
  expect(summary).toHaveTextContent("今日餐數2餐");
  expect(summary).toHaveTextContent("已知部分卡路里");
  expect(summary).not.toHaveTextContent("已知部分卡路里195–260kcal");
  expect(summary).toHaveTextContent(
    "以上並非全日總數：1 餐未完整計入，尚有 1 項食物未能計算，未知不代表零。"
  );
});

it("never renders an older account's late cache result after switching users", async () => {
  const record = (uid: string): MealRecord => ({
    ...newDraft(),
    userId: uid,
    updatedAt: new Date().toISOString(),
    mutationId: crypto.randomUUID(),
    items: [
      {
        ...createEditableFoodItems(demoFoodAnalysis.foods)[0],
        displayName: `meal-${uid}`,
      },
    ],
  });
  let finishA!: (value: MealRecord[]) => void;
  const delayed = new Promise<MealRecord[]>((resolve) => {
    finishA = resolve;
  });
  fixture.list.mockImplementation((uid: string) =>
    uid === "a" ? delayed : Promise.resolve([record("b")])
  );
  render(<MealJournal initialProviderMode="demo" />);
  await act(async () => {
    fixture.callback!({ uid: "a", email: "a@example.com" });
  });
  await waitFor(() => expect(fixture.list).toHaveBeenCalledWith("a"));
  fixture.uid = "b";
  await act(async () => {
    fixture.callback!({ uid: "b", email: "b@example.com" });
  });
  await screen.findByRole("heading", { name: "meal-b" });
  await act(async () => {
    finishA([record("a")]);
  });
  expect(
    screen.queryByRole("heading", { name: "meal-a" })
  ).not.toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "meal-b" })).toBeVisible();
});

it("shows the corrected History meal and the original AI suggestion separately", async () => {
  const original = createEditableFoodItems([
    {
      ...demoFoodAnalysis.foods[1],
      displayName: "烤雞肉",
      normalizedName: "grilled chicken",
      portionMin: 280,
      portionMax: 420,
    },
  ])[0];
  const corrected: MealRecord = {
    ...newDraft(),
    userId: "a",
    mode: "live",
    analysis: {
      ...demoFoodAnalysis,
      foods: [
        {
          ...demoFoodAnalysis.foods[1],
          displayName: "烤雞肉",
          normalizedName: "grilled chicken",
          portionMin: 280,
          portionMax: 420,
        },
      ],
    },
    originalItems: [original],
    items: [
      {
        ...original,
        displayName: "三文魚",
        normalizedName: "三文魚",
        portionMin: 180,
        portionMax: 180,
      },
    ],
    updatedAt: new Date().toISOString(),
    mutationId: crypto.randomUUID(),
  };
  fixture.list.mockResolvedValue([corrected]);
  render(<MealJournal initialProviderMode="live" />);
  await act(async () =>
    fixture.callback!({ uid: "a", email: "a@example.com" })
  );
  fireEvent.click(screen.getByRole("button", { name: "歷史" }));
  const meal = screen.getByRole("article");
  expect(within(meal).getByRole("heading", { name: "三文魚" })).toBeVisible();
  expect(meal).not.toHaveTextContent("你食了");
  fireEvent.click(within(meal).getByText("查看原始 AI 辨識"));
  const details = within(meal).getByText("查看原始 AI 辨識").closest("details");
  expect(details).toHaveTextContent("烤雞肉：約 280–420 克 (g)");
  expect(details).not.toHaveTextContent("三文魚");
});

it("computes native DOM accessible names matching visible text for brand and meal-entry controls", async () => {
  fixture.list.mockResolvedValue([]);
  fixture.syncedAt.a = "2026-10-07T00:00:00.000Z";
  render(<MealJournal initialProviderMode="live" />);
  await act(async () =>
    fixture.callback!({ uid: "a", email: "a@example.com" })
  );

  const brand = screen.getByRole("link", { name: "KcalCue 每日飲食小記" });
  expect(brand).not.toHaveAttribute("aria-label");
  expect(brand).toHaveTextContent("KcalCue 每日飲食小記");

  const quickAi = screen.getByRole("button", { name: "AI 相片辨識 相片起草" });
  expect(quickAi).not.toHaveAttribute("aria-label");
  expect(quickAi).toHaveTextContent("AI 相片辨識 相片起草");

  const quickManual = screen.getByRole("button", { name: "手動記餐 最快記低" });
  expect(quickManual).not.toHaveAttribute("aria-label");
  expect(quickManual).toHaveTextContent("手動記餐 最快記低");

  const emptyAi = screen.getByRole("button", { name: "用相片 AI 辨識" });
  expect(emptyAi).not.toHaveAttribute("aria-label");
  expect(emptyAi).toHaveTextContent("用相片 AI 辨識");

  const emptyManual = screen.getByRole("button", { name: "手動記一餐" });
  expect(emptyManual).not.toHaveAttribute("aria-label");
  expect(emptyManual).toHaveTextContent("手動記一餐");

  await act(async () => {
    window.location.hash = "#new";
    window.dispatchEvent(new Event("hashchange"));
  });

  const cardAi = screen.getByRole("button", {
    name: "用相片 AI 辨識 先起草，再由你逐項確認",
  });
  expect(cardAi).not.toHaveAttribute("aria-label");
  expect(cardAi).toHaveTextContent("用相片 AI 辨識 先起草，再由你逐項確認");

  const cardManual = screen.getByRole("button", {
    name: "手動記一餐 最直接 · 唔需要相片",
  });
  expect(cardManual).not.toHaveAttribute("aria-label");
  expect(cardManual).toHaveTextContent("手動記一餐 最直接 · 唔需要相片");
});

it("renders a single main#main-content landmark across Today, History, New-start, Draft editor, and Account views", async () => {
  fixture.list.mockResolvedValue([]);
  const { container } = render(<MealJournal initialProviderMode="live" />);

  // Loading state before auth resolves
  expect(container.querySelectorAll("main")).toHaveLength(1);
  expect(container.querySelector("main#main-content")).toHaveAttribute(
    "tabindex",
    "-1"
  );

  await act(async () =>
    fixture.callback!({ uid: "a", email: "a@example.com" })
  );

  // Today view
  expect(container.querySelectorAll("main")).toHaveLength(1);
  expect(container.querySelector("main#main-content")).toHaveAttribute(
    "tabindex",
    "-1"
  );
  expect(container.querySelectorAll("h1")).toHaveLength(1);

  // History view
  fireEvent.click(screen.getByRole("button", { name: "歷史" }));
  expect(container.querySelectorAll("main")).toHaveLength(1);
  expect(container.querySelector("main#main-content")).toHaveAttribute(
    "tabindex",
    "-1"
  );
  expect(container.querySelectorAll("h1")).toHaveLength(1);

  // New-start view via hash
  await act(async () => {
    window.location.hash = "#new";
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
  expect(container.querySelectorAll("main")).toHaveLength(1);
  expect(container.querySelector("main#main-content")).toHaveAttribute(
    "tabindex",
    "-1"
  );
  expect(container.querySelectorAll("h1")).toHaveLength(1);
  expect(
    screen.getByRole("group", { name: "新增餐點方式" })
  ).toBeInTheDocument();

  // Draft editor view
  fireEvent.click(screen.getByRole("button", { name: /^手動記一餐/ }));
  expect(container.querySelectorAll("main")).toHaveLength(1);
  const editorMain = container.querySelector(
    "main.journal-editor#main-content"
  );
  expect(editorMain).toBeInTheDocument();
  expect(editorMain).toHaveAttribute("tabindex", "-1");
  expect(screen.getByTestId("mock-kcalcue-app")).toHaveAttribute(
    "data-embedded",
    "true"
  );
  expect(container.querySelectorAll("h1")).toHaveLength(1);

  // Skip-link hashchange (#main-content) must not reset tab or clear active draft
  await act(async () => {
    window.location.hash = "#main-content";
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
  expect(
    screen.getByRole("heading", { level: 1, name: "新餐點草稿" })
  ).toBeInTheDocument();

  // Account view: PwaControls inside main after h1
  fireEvent.click(screen.getByRole("button", { name: "帳戶與安裝" }));
  expect(container.querySelectorAll("main")).toHaveLength(1);
  const accountMain = container.querySelector("main#main-content")!;
  expect(accountMain).toHaveAttribute("tabindex", "-1");
  const accountH1 = within(accountMain as HTMLElement).getByRole("heading", {
    level: 1,
    name: "帳戶與資料",
  });
  const pwaHeading = within(accountMain as HTMLElement).getByRole("heading", {
    level: 2,
    name: "安裝 KcalCue",
  });
  expect(
    accountH1.compareDocumentPosition(pwaHeading) &
      Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy();
});

it("keeps Today calories complete when only macros are missing and shows per-macro counts instead of Math.min", async () => {
  const base = createEditableFoodItems([demoFoodAnalysis.foods[0]])[0];
  const baseMatch = new LocalNutritionProvider().resolve(
    foodEstimateSchema.parse(base)
  );
  const itemA = {
    ...base,
    id: "macro-a",
    portionMin: 100,
    portionMax: 100,
    nutritionMatch: {
      ...baseMatch,
      includedInTotal: true,
      profile: {
        ...baseMatch.profile!,
        nutrientsPer100g: {
          calories: { min: 150, max: 160 },
          protein: { min: 12, max: 14 },
          carbs: undefined as unknown as { min: number; max: number },
          fat: { min: 4, max: 5 },
        },
      },
    },
  };
  const itemB = {
    ...base,
    id: "macro-b",
    portionMin: 100,
    portionMax: 100,
    nutritionMatch: {
      ...baseMatch,
      includedInTotal: true,
      profile: {
        ...baseMatch.profile!,
        nutrientsPer100g: {
          calories: { min: 100, max: 110 },
          protein: { min: Number.NaN, max: Number.NaN },
          carbs: { min: 22, max: 24 },
          fat: { min: Number.NaN, max: Number.NaN },
        },
      },
    },
  };
  const meal: MealRecord = {
    ...newDraft(),
    userId: "a",
    mode: "manual",
    items: [itemA, itemB],
    updatedAt: new Date().toISOString(),
    mutationId: crypto.randomUUID(),
  };
  fixture.list.mockResolvedValue([meal]);
  render(<MealJournal initialProviderMode="demo" />);
  await act(async () => {
    fixture.callback!({ uid: "a", email: "a@example.com" });
  });
  const summary = await screen.findByLabelText("今日摘要");
  await waitFor(() => expect(summary).toHaveTextContent("卡路里250–270kcal"));
  expect(summary).not.toHaveTextContent("已知部分卡路里");
  expect(summary).toHaveTextContent(
    "營養素部分估算：蛋白質 1／2 項、碳水 1／2 項、脂肪 1／2 項（未計入項目不代表零營養）。"
  );
  expect(summary).not.toHaveTextContent("只計入 1／2 項食物");
});

it("shows inline error state for invalid History filter dates and clears it on reset, valid input, or picker selection", async () => {
  fixture.list.mockResolvedValue([]);
  fixture.syncedAt.a = "2026-10-07T00:00:00.000Z";
  render(<MealJournal initialProviderMode="live" />);
  await act(async () =>
    fixture.callback!({ uid: "a", email: "a@example.com" })
  );

  fireEvent.click(screen.getByRole("button", { name: "歷史" }));

  const main = screen.getByRole("main");
  const getFilterInput = () =>
    screen.getByLabelText("按日期查看") as HTMLInputElement;
  let filterInput = getFilterInput();
  const initialErrorId = `${filterInput.id}-error`;

  expect(filterInput).not.toHaveAttribute("aria-invalid");
  expect(filterInput).not.toHaveAttribute("aria-describedby");
  expect(within(main).queryByRole("alert")).not.toBeInTheDocument();

  // Typing an invalid date activates aria-invalid, aria-describedby, and inline alert
  fireEvent.change(filterInput, { target: { value: "32/13/2026" } });
  expect(filterInput).toHaveAttribute("aria-invalid", "true");
  expect(filterInput).toHaveAttribute("aria-describedby", initialErrorId);
  const errorAlert = within(main).getByRole("alert");
  expect(errorAlert).toHaveAttribute("id", initialErrorId);
  expect(errorAlert).toHaveClass("date-input-error");
  expect(errorAlert).toHaveTextContent(
    "請輸入有效日期（日/月/年，例如 29/11/2026）"
  );

  // Clicking 全部日期 resets the filter and clears error state
  fireEvent.click(screen.getByRole("button", { name: "全部日期" }));
  filterInput = getFilterInput();
  expect(filterInput).toHaveValue("");
  expect(filterInput).not.toHaveAttribute("aria-invalid");
  expect(filterInput).not.toHaveAttribute("aria-describedby");
  expect(within(main).queryByRole("alert")).not.toBeInTheDocument();

  // Typing an invalid date then recovering with a valid date clears error state
  fireEvent.change(filterInput, { target: { value: "99/99/2026" } });
  expect(filterInput).toHaveAttribute("aria-invalid", "true");
  expect(within(main).getByRole("alert")).toHaveTextContent("請輸入有效日期");

  fireEvent.change(filterInput, { target: { value: "29/11/2026" } });
  expect(filterInput).not.toHaveAttribute("aria-invalid");
  expect(filterInput).not.toHaveAttribute("aria-describedby");
  expect(within(main).queryByRole("alert")).not.toBeInTheDocument();

  // Typing an invalid date then selecting from the native calendar picker clears error state
  fireEvent.change(filterInput, { target: { value: "32/13/2026" } });
  expect(filterInput).toHaveAttribute("aria-invalid", "true");
  const picker = filterInput
    .closest(".date-input-wrap")
    ?.querySelector("input.date-input-picker") as HTMLInputElement;
  expect(picker).not.toBeNull();
  fireEvent.change(picker, { target: { value: "2026-10-07" } });
  expect(filterInput).toHaveValue("07/10/2026");
  expect(filterInput).not.toHaveAttribute("aria-invalid");
  expect(filterInput).not.toHaveAttribute("aria-describedby");
  expect(within(main).queryByRole("alert")).not.toBeInTheDocument();
});

it("shows persistent inline error state for required and invalid Meal Editor dates and preserves native validity", async () => {
  fixture.list.mockResolvedValue([]);
  fixture.cachedDraft = {
    ...newDraft(),
    date: "2026-10-07",
    userId: "a",
    updatedAt: "2026-10-07T00:00:00.000Z",
    mutationId: crypto.randomUUID(),
    items: createEditableFoodItems(demoFoodAnalysis.foods),
  } as MealRecord;
  render(<MealJournal initialProviderMode="live" />);
  await act(async () =>
    fixture.callback!({ uid: "a", email: "a@example.com" })
  );
  fireEvent.click(await screen.findByRole("button", { name: "繼續草稿" }));

  const main = screen.getByRole("main");
  const dateInput = screen.getByLabelText("日期") as HTMLInputElement;
  const errorId = `${dateInput.id}-error`;

  expect(dateInput).not.toHaveAttribute("aria-invalid");
  expect(dateInput).not.toHaveAttribute("aria-describedby");

  // Clearing the required date shows required error and keeps native validity invalid
  fireEvent.change(dateInput, { target: { value: "" } });
  expect(dateInput).toHaveAttribute("aria-invalid", "true");
  expect(dateInput).toHaveAttribute("aria-describedby", errorId);
  expect(dateInput.validity.valid).toBe(false);
  expect(within(main).getByRole("alert")).toHaveAttribute("id", errorId);
  expect(within(main).getByRole("alert")).toHaveTextContent(
    "請輸入日期（日/月/年，例如 29/11/2026）"
  );

  // Blurring preserves the inline error
  fireEvent.blur(dateInput);
  expect(dateInput).toHaveAttribute("aria-invalid", "true");
  expect(dateInput).toHaveAttribute("aria-describedby", errorId);
  expect(within(main).getByRole("alert")).toHaveTextContent(
    "請輸入日期（日/月/年，例如 29/11/2026）"
  );

  // Typing an invalid date updates the inline error and keeps native validity invalid
  fireEvent.change(dateInput, { target: { value: "32/13/2026" } });
  expect(dateInput).toHaveAttribute("aria-invalid", "true");
  expect(dateInput).toHaveAttribute("aria-describedby", errorId);
  expect(dateInput.validity.valid).toBe(false);
  expect(within(main).getByRole("alert")).toHaveTextContent(
    "請輸入有效日期（日/月/年，例如 29/11/2026）"
  );

  // Selecting a valid date via the calendar picker clears error and restores validity
  const picker = dateInput
    .closest(".date-input-wrap")
    ?.querySelector("input.date-input-picker") as HTMLInputElement;
  expect(picker).not.toBeNull();
  await act(async () => {
    fireEvent.change(picker, { target: { value: "2026-11-29" } });
  });
  expect(dateInput).toHaveValue("29/11/2026");
  expect(dateInput).not.toHaveAttribute("aria-invalid");
  expect(dateInput).not.toHaveAttribute("aria-describedby");
  expect(dateInput.validity.valid).toBe(true);
  expect(within(main).queryByRole("alert")).not.toBeInTheDocument();
});

it("resets stale invalid DateInput text on same-day in-place draft switch and allows saving", async () => {
  fixture.list.mockResolvedValue([]);
  fixture.save.mockResolvedValue(undefined);
  fixture.cachedDraft = {
    ...newDraft(),
    date: "2026-10-07",
    photo: "data:image/jpeg;base64,ZmFrZQ==",
    userId: "a",
    updatedAt: "2026-10-07T00:00:00.000Z",
    mutationId: crypto.randomUUID(),
    items: createEditableFoodItems(demoFoodAnalysis.foods),
  } as MealRecord;
  render(<MealJournal initialProviderMode="live" />);
  await act(async () =>
    fixture.callback!({ uid: "a", email: "a@example.com" })
  );
  fireEvent.click(await screen.findByRole("button", { name: "繼續草稿" }));

  const main = screen.getByRole("main");
  const beforeSwitch = screen.getByLabelText("日期") as HTMLInputElement;
  fireEvent.change(beforeSwitch, { target: { value: "32/13/2026" } });
  expect(beforeSwitch).toHaveAttribute("aria-invalid", "true");
  expect(beforeSwitch.validity.valid).toBe(false);
  expect(within(main).getByRole("alert")).toHaveTextContent(
    "請輸入有效日期（日/月/年，例如 29/11/2026）"
  );

  // Trigger an in-place same-day draft switch via openDraft
  fireEvent.click(screen.getByRole("button", { name: "移除草稿圖片" }));

  const afterSwitch = screen.getByLabelText("日期") as HTMLInputElement;
  expect(afterSwitch).toHaveValue("07/10/2026");
  expect(afterSwitch).not.toHaveAttribute("aria-invalid");
  expect(afterSwitch).not.toHaveAttribute("aria-describedby");
  expect(afterSwitch.validity.valid).toBe(true);
  expect(within(main).queryByRole("alert")).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "離線儲存餐點" }));
  await waitFor(() => expect(fixture.save).toHaveBeenCalledTimes(1));
});

it("resets cleared required DateInput state on same-day in-place draft switch and allows saving", async () => {
  fixture.list.mockResolvedValue([]);
  fixture.save.mockResolvedValue(undefined);
  fixture.cachedDraft = {
    ...newDraft(),
    date: "2026-10-07",
    photo: "data:image/jpeg;base64,ZmFrZQ==",
    userId: "a",
    updatedAt: "2026-10-07T00:00:00.000Z",
    mutationId: crypto.randomUUID(),
    items: createEditableFoodItems(demoFoodAnalysis.foods),
  } as MealRecord;
  render(<MealJournal initialProviderMode="live" />);
  await act(async () =>
    fixture.callback!({ uid: "a", email: "a@example.com" })
  );
  fireEvent.click(await screen.findByRole("button", { name: "繼續草稿" }));

  const main = screen.getByRole("main");
  const beforeSwitch = screen.getByLabelText("日期") as HTMLInputElement;
  fireEvent.change(beforeSwitch, { target: { value: "" } });
  expect(beforeSwitch).toHaveAttribute("aria-invalid", "true");
  expect(beforeSwitch.validity.valid).toBe(false);
  expect(within(main).getByRole("alert")).toHaveTextContent(
    "請輸入日期（日/月/年，例如 29/11/2026）"
  );

  // Trigger an in-place same-day draft switch via openDraft
  fireEvent.click(screen.getByRole("button", { name: "移除草稿圖片" }));

  const afterSwitch = screen.getByLabelText("日期") as HTMLInputElement;
  expect(afterSwitch).toHaveValue("07/10/2026");
  expect(afterSwitch).not.toHaveAttribute("aria-invalid");
  expect(afterSwitch).not.toHaveAttribute("aria-describedby");
  expect(afterSwitch.validity.valid).toBe(true);
  expect(within(main).queryByRole("alert")).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "離線儲存餐點" }));
  await waitFor(() => expect(fixture.save).toHaveBeenCalledTimes(1));
});

it("links #meal-journal-note-error in #meal-journal-note aria-describedby only when exceeding 500 code points", async () => {
  fixture.list.mockResolvedValue([]);
  fixture.cachedDraft = {
    ...newDraft(),
    userId: "a",
    updatedAt: "2026-10-07T00:00:00.000Z",
    mutationId: crypto.randomUUID(),
    items: createEditableFoodItems(demoFoodAnalysis.foods),
  } as MealRecord;
  render(<MealJournal initialProviderMode="live" />);
  await act(async () =>
    fixture.callback!({ uid: "a", email: "a@example.com" })
  );
  fireEvent.click(await screen.findByRole("button", { name: "繼續草稿" }));

  const note = screen.getByLabelText("餐點備註（選填）");
  expect(note).toHaveAttribute(
    "aria-describedby",
    "meal-journal-note-help meal-journal-note-count"
  );
  expect(note).not.toHaveAttribute("aria-invalid");
  expect(document.getElementById("meal-journal-note-error")).toBeNull();

  await act(async () => {
    fireEvent.change(note, { target: { value: "a".repeat(501) } });
  });
  expect(note).toHaveAttribute("aria-invalid", "true");
  expect(note).toHaveAttribute(
    "aria-describedby",
    "meal-journal-note-help meal-journal-note-count meal-journal-note-error"
  );
  const noteError = document.getElementById("meal-journal-note-error");
  expect(noteError).not.toBeNull();
  expect(noteError).toHaveAttribute("role", "alert");

  await act(async () => {
    fireEvent.change(note, { target: { value: "a".repeat(500) } });
  });
  expect(note).not.toHaveAttribute("aria-invalid");
  expect(note).toHaveAttribute(
    "aria-describedby",
    "meal-journal-note-help meal-journal-note-count"
  );
  expect(document.getElementById("meal-journal-note-error")).toBeNull();
});

it("shows inline error and focuses required meal time input on blur and submit without calling reportValidity", async () => {
  fixture.list.mockResolvedValue([]);
  fixture.cachedDraft = {
    ...newDraft(),
    date: "2026-10-07",
    time: "12:30",
    userId: "a",
    updatedAt: "2026-10-07T00:00:00.000Z",
    mutationId: crypto.randomUUID(),
    items: createEditableFoodItems(demoFoodAnalysis.foods),
  } as MealRecord;
  render(<MealJournal initialProviderMode="live" />);
  await act(async () =>
    fixture.callback!({ uid: "a", email: "a@example.com" })
  );
  fireEvent.click(await screen.findByRole("button", { name: "繼續草稿" }));

  const timeInput = screen.getByLabelText("時間") as HTMLInputElement;
  const errorId = `${timeInput.id}-error`;
  const reportValiditySpy = vi.spyOn(timeInput, "reportValidity");

  expect(timeInput).not.toHaveAttribute("aria-invalid");
  expect(timeInput).not.toHaveAttribute("aria-describedby");

  // Clear time without blurring and click Save
  fireEvent.change(timeInput, { target: { value: "" } });
  expect(document.getElementById(errorId)).toBeNull();

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "離線儲存餐點" }));
  });

  expect(reportValiditySpy).not.toHaveBeenCalled();
  expect(timeInput).toHaveFocus();
  expect(timeInput).toHaveAttribute("aria-invalid", "true");
  expect(timeInput).toHaveAttribute("aria-describedby", errorId);
  expect(document.getElementById(errorId)).toHaveTextContent("請輸入時間。");
  expect(fixture.save).not.toHaveBeenCalled();

  // Enter valid time -> clears error
  fireEvent.change(timeInput, { target: { value: "13:00" } });
  expect(timeInput).not.toHaveAttribute("aria-invalid");
  expect(timeInput).not.toHaveAttribute("aria-describedby");
  expect(document.getElementById(errorId)).toBeNull();

  // Clear time and blur -> shows error on blur too
  fireEvent.change(timeInput, { target: { value: "" } });
  fireEvent.blur(timeInput);
  expect(timeInput).toHaveAttribute("aria-invalid", "true");
  expect(document.getElementById(errorId)).toHaveTextContent("請輸入時間。");
});
