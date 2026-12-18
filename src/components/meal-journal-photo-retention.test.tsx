// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createEditableFoodItems } from "@/lib/domain/editable-meal";
import { demoFoodAnalysis } from "@/lib/providers/food-vision/demo";
import { newDraft, type MealRecord } from "@/lib/meals/types";

const fixture = vi.hoisted(() => ({
  callback: null as null | ((user: { uid: string; email: string }) => void),
  list: vi.fn(),
  state: vi.fn(),
  save: vi.fn(),
  saveWithPhoto: vi.fn(),
  saveQueuedWithoutPhoto: vi.fn(),
  requeueExpiredPhotoUpload: vi.fn(),
  sync: vi.fn(),
  write: vi.fn(),
  preparePhoto: vi.fn(),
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
  RepositoryError: class extends Error {
    constructor(
      public code: string,
      public status: number
    ) {
      super(code);
    }
  },
  MealRepository: class {
    list = fixture.list;
    state = fixture.state;
    save = fixture.save;
    saveWithPhoto = fixture.saveWithPhoto;
    saveQueuedWithoutPhoto = fixture.saveQueuedWithoutPhoto;
    requeueExpiredPhotoUpload = fixture.requeueExpiredPhotoUpload;
    sync = fixture.sync;
  },
}));
vi.mock("@/lib/meals/cache", () => ({
  draftTabId: () => "test-tab",
  prepareDraftTabId: async () => "test-tab",
  localMeals: {
    read: async () => ({ records: [], draft: null, syncedAt: null }),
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
    onDraftChange,
  }: {
    onPhotoSelected: (file: File) => void;
    onDraftChange: (change: {
      mode: "live";
      analysis: typeof demoFoodAnalysis;
      items: ReturnType<typeof createEditableFoodItems>;
    }) => void;
  }) => (
    <div>
      <button
        type="button"
        onClick={() => {
          onDraftChange({
            mode: "live",
            analysis: demoFoodAnalysis,
            items: createEditableFoodItems(demoFoodAnalysis.foods),
          });
          onPhotoSelected(
            new File(["photo"], "meal.jpg", { type: "image/jpeg" })
          );
        }}
      >
        模擬AI起草並選圖
      </button>
      <button
        type="button"
        onClick={() => {
          onPhotoSelected(
            new File(["photo"], "meal.jpg", { type: "image/jpeg" })
          );
        }}
      >
        僅選取草稿圖片
      </button>
    </div>
  ),
}));
vi.mock("./pwa-controls", () => ({ PwaControls: () => null }));
vi.mock("./firebase-account", () => ({ Account: () => null }));

import { MealJournal } from "./meal-journal";

beforeEach(() => {
  fixture.list.mockReset().mockResolvedValue([]);
  fixture.state
    .mockReset()
    .mockResolvedValue({ remote: [], jobs: [], syncedAt: null });
  fixture.save.mockReset().mockImplementation(async (draft, mutationId) => ({
    ...draft,
    userId: "a",
    mutationId,
    version: draft.version + 1,
    updatedAt: new Date().toISOString(),
  }));
  fixture.saveWithPhoto
    .mockReset()
    .mockImplementation(async (draft, mutationId) => ({
      ...draft,
      userId: "a",
      mutationId,
      version: draft.version + 1,
      updatedAt: new Date().toISOString(),
    }));
  fixture.saveQueuedWithoutPhoto
    .mockReset()
    .mockResolvedValue(crypto.randomUUID());
  fixture.requeueExpiredPhotoUpload.mockReset().mockResolvedValue({
    mutationId: crypto.randomUUID(),
    uploadId: crypto.randomUUID(),
  });
  fixture.sync.mockReset();
  fixture.write.mockReset();
  fixture.preparePhoto
    .mockReset()
    .mockResolvedValue(new Blob(["jpeg"], { type: "image/jpeg" }));
  fixture.uid = "a";
  localStorage.clear();
  window.history.replaceState(null, "", "#today");
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    value: false,
  });
});

afterEach(cleanup);

it("hides photo retention opt-in and preserves non-saving privacy copy when disabled", async () => {
  render(
    <MealJournal
      initialProviderMode="live"
      initialPhotoUploadsEnabled={false}
    />
  );
  await act(async () => {
    fixture.callback?.({ uid: "a", email: "a@example.com" });
  });

  fireEvent.click(screen.getByRole("button", { name: "帳戶與安裝" }));
  expect(screen.getByText(/不會存入 Firebase Storage/)).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "新增" }));
  fireEvent.click(screen.getByRole("button", { name: "模擬AI起草並選圖" }));
  await waitFor(() => expect(fixture.preparePhoto).toHaveBeenCalled());
  expect(
    screen.queryByRole("checkbox", { name: /儲存餐點縮圖供歷史查看/ })
  ).not.toBeInTheDocument();
});

it("defaults opt-in unchecked, queues photo atomically when checked offline, and supports remove + escape hatch", async () => {
  const blockedJob = {
    id: crypto.randomUUID(),
    kind: "save" as const,
    expectedVersion: 0,
    error: "photo_output_too_large",
    photoUpload: {
      uploadId: crypto.randomUUID(),
      sha256: "a".repeat(64),
      byteSize: 100,
      pipelineVersion: 1,
      status: "pending" as const,
    },
    record: {
      ...newDraft(),
      userId: "a",
      version: 1,
      mutationId: crypto.randomUUID(),
      updatedAt: new Date().toISOString(),
      items: createEditableFoodItems(demoFoodAnalysis.foods),
    } satisfies MealRecord,
  };
  fixture.state.mockResolvedValue({
    remote: [],
    jobs: [blockedJob],
    syncedAt: null,
  });

  render(
    <MealJournal initialProviderMode="live" initialPhotoUploadsEnabled={true} />
  );
  await act(async () => {
    fixture.callback?.({ uid: "a", email: "a@example.com" });
  });

  // Blocked photo upload job offers escape hatch without photo.
  fireEvent.click(
    await screen.findByRole("button", { name: "不附圖儲存餐點" })
  );
  await waitFor(() =>
    expect(fixture.saveQueuedWithoutPhoto).toHaveBeenCalledWith(
      blockedJob.record.id,
      blockedJob.id,
      "a"
    )
  );

  // Privacy copy reflects optional thumbnail retention when enabled.
  fireEvent.click(screen.getByRole("button", { name: "帳戶與安裝" }));
  expect(
    screen.getByText(/只有在你明確勾選「儲存餐點縮圖供歷史查看」並儲存後/)
  ).toBeInTheDocument();

  // Opt-in starts unchecked, and checking it saves via saveWithPhoto + local pending message offline.
  fireEvent.click(screen.getByRole("button", { name: "新增" }));
  fireEvent.click(screen.getByRole("button", { name: "模擬AI起草並選圖" }));
  const checkbox = await screen.findByRole("checkbox", {
    name: /儲存餐點縮圖供歷史查看/,
  });
  expect(checkbox).not.toBeChecked();
  fireEvent.click(checkbox);
  expect(checkbox).toBeChecked();

  fixture.saveWithPhoto.mockImplementationOnce(
    async (draft, mutationId, uploadId) => {
      const record = {
        ...draft,
        userId: "a",
        mutationId,
        version: draft.version + 1,
        updatedAt: new Date().toISOString(),
      };
      fixture.state.mockResolvedValue({
        remote: [],
        jobs: [
          {
            id: mutationId,
            kind: "save",
            expectedVersion: draft.version,
            photoUpload: {
              uploadId,
              sha256: "a".repeat(64),
              byteSize: 4,
              pipelineVersion: 1,
              status: "pending",
            },
            record,
          },
        ],
        syncedAt: null,
      });
      return record;
    }
  );

  fireEvent.click(screen.getByRole("button", { name: /離線儲存餐點/ }));
  await waitFor(() => expect(fixture.saveWithPhoto).toHaveBeenCalledTimes(1));
  expect(
    await screen.findByText("已保留本機；餐點及附圖待同步。")
  ).toBeInTheDocument();
});

it("offers retry-upload and save-without-photo actions when a staged photo expires (photo_not_staged)", async () => {
  const expiredStagedJob = {
    id: crypto.randomUUID(),
    kind: "save" as const,
    expectedVersion: 0,
    error: "photo_not_staged",
    photoUpload: {
      uploadId: crypto.randomUUID(),
      sha256: "a".repeat(64),
      byteSize: 100,
      pipelineVersion: 1,
      status: "staged" as const,
    },
    record: {
      ...newDraft(),
      userId: "a",
      version: 1,
      mutationId: crypto.randomUUID(),
      updatedAt: new Date().toISOString(),
      items: createEditableFoodItems(demoFoodAnalysis.foods),
    } satisfies MealRecord,
  };
  fixture.state.mockResolvedValue({
    remote: [],
    jobs: [expiredStagedJob],
    syncedAt: null,
  });

  render(
    <MealJournal initialProviderMode="live" initialPhotoUploadsEnabled={true} />
  );
  await act(async () => {
    fixture.callback?.({ uid: "a", email: "a@example.com" });
  });

  expect(
    await screen.findByRole("button", { name: "不附圖儲存餐點" })
  ).toBeInTheDocument();
  const retryBtn = screen.getByRole("button", { name: "重新上傳附圖" });
  fireEvent.click(retryBtn);
  await waitFor(() =>
    expect(fixture.requeueExpiredPhotoUpload).toHaveBeenCalledWith(
      expiredStagedJob.record.id,
      expiredStagedJob.id,
      "a"
    )
  );
});

it("renders saved meal photo picker as a native button and tracks --save-bar-height when editor is active", async () => {
  const savedRecord: MealRecord = {
    ...newDraft(),
    userId: "a",
    version: 1,
    mutationId: crypto.randomUUID(),
    updatedAt: new Date().toISOString(),
    items: createEditableFoodItems(demoFoodAnalysis.foods),
  };
  fixture.state.mockResolvedValue({
    remote: [savedRecord],
    jobs: [],
    syncedAt: new Date().toISOString(),
  });

  const observe = vi.fn();
  const disconnect = vi.fn();
  let resizeCallback: ResizeObserverCallback | null = null;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: ResizeObserverCallback) {
        resizeCallback = callback;
      }
      observe = observe;
      disconnect = disconnect;
      unobserve = vi.fn();
    }
  );

  try {
    render(
      <MealJournal
        initialProviderMode="live"
        initialPhotoUploadsEnabled={true}
      />
    );
    await act(async () => {
      fixture.callback?.({ uid: "a", email: "a@example.com" });
    });

    expect(
      document.documentElement.style.getPropertyValue("--save-bar-height")
    ).toBe("0px");

    fireEvent.click(await screen.findByRole("button", { name: "查看／修正" }));

    const pickerButton = await screen.findByRole("button", {
      name: "附設餐點縮圖",
    });
    expect(pickerButton.tagName).toBe("BUTTON");
    expect(pickerButton).toHaveAttribute("type", "button");
    expect(pickerButton.closest("label")).toBeNull();
    expect(observe).toHaveBeenCalledTimes(1);

    act(() => {
      resizeCallback?.(
        [
          {
            borderBoxSize: [{ blockSize: 118, inlineSize: 360 }],
          } as unknown as ResizeObserverEntry,
        ],
        {} as ResizeObserver
      );
    });
    expect(
      document.documentElement.style.getPropertyValue("--save-bar-height")
    ).toBe("118px");

    fireEvent.click(screen.getByRole("button", { name: "放棄修改" }));
    await waitFor(() =>
      expect(
        document.documentElement.style.getPropertyValue("--save-bar-height")
      ).toBe("0px")
    );
    expect(disconnect).toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("updates saved and draft photo flags in place without remounting KcalCueApp and transfers focus", async () => {
  const savedRecord: MealRecord = {
    ...newDraft(),
    userId: "a",
    version: 1,
    mutationId: crypto.randomUUID(),
    updatedAt: new Date().toISOString(),
    items: createEditableFoodItems(demoFoodAnalysis.foods),
    photoRef: {
      attachmentId: crypto.randomUUID(),
      generation: "1",
      contentType: "image/jpeg",
      width: 80,
      height: 60,
      byteSize: 100,
    },
  };
  fixture.state.mockResolvedValue({
    remote: [savedRecord],
    jobs: [],
    syncedAt: new Date().toISOString(),
  });

  render(
    <MealJournal initialProviderMode="live" initialPhotoUploadsEnabled={true} />
  );
  await act(async () => {
    fixture.callback?.({ uid: "a", email: "a@example.com" });
  });

  fireEvent.click(await screen.findByRole("button", { name: "查看／修正" }));
  const editorProbe = await screen.findByRole("button", {
    name: "模擬AI起草並選圖",
  });

  const removeSavedBtn = screen.getByRole("button", {
    name: "移除已保存圖片",
  });
  removeSavedBtn.focus();
  fireEvent.click(removeSavedBtn);

  const keepSavedBtn = screen.getByRole("button", { name: "保留原附圖" });
  expect(document.activeElement).toBe(keepSavedBtn);
  expect(screen.getByRole("button", { name: "模擬AI起草並選圖" })).toBe(
    editorProbe
  );

  fireEvent.click(keepSavedBtn);
  const restoredRemoveSavedBtn = screen.getByRole("button", {
    name: "移除已保存圖片",
  });
  expect(document.activeElement).toBe(restoredRemoveSavedBtn);
  expect(screen.getByRole("button", { name: "模擬AI起草並選圖" })).toBe(
    editorProbe
  );

  // Removing a draft photo remounts KcalCueApp (it holds the selected file)
  // and still hands focus to the saved-photo toggle.
  fireEvent.click(editorProbe);
  const removeDraftBtn = await screen.findByRole("button", {
    name: "移除草稿圖片",
  });
  removeDraftBtn.focus();
  fireEvent.click(removeDraftBtn);

  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "移除已保存圖片" })
  );
  expect(screen.getByRole("button", { name: "模擬AI起草並選圖" })).not.toBe(
    editorProbe
  );
});

it("preserves untouched saved meal baseline when removing a draft photo", async () => {
  const savedRecord: MealRecord = {
    ...newDraft(),
    userId: "a",
    version: 1,
    mutationId: crypto.randomUUID(),
    updatedAt: new Date().toISOString(),
    items: createEditableFoodItems(demoFoodAnalysis.foods),
    photoRef: {
      attachmentId: crypto.randomUUID(),
      generation: "1",
      contentType: "image/jpeg",
      width: 80,
      height: 60,
      byteSize: 100,
    },
  };
  fixture.state.mockResolvedValue({
    remote: [savedRecord],
    jobs: [],
    syncedAt: new Date().toISOString(),
  });

  render(
    <MealJournal initialProviderMode="live" initialPhotoUploadsEnabled={true} />
  );
  await act(async () => {
    fixture.callback?.({ uid: "a", email: "a@example.com" });
  });

  fireEvent.click(await screen.findByRole("button", { name: "查看／修正" }));
  const photoOnlyBtn = await screen.findByRole("button", {
    name: "僅選取草稿圖片",
  });

  fireEvent.click(photoOnlyBtn);
  const removeDraftBtn = await screen.findByRole("button", {
    name: "移除草稿圖片",
  });
  await waitFor(() =>
    expect(fixture.write).toHaveBeenLastCalledWith(
      "a",
      expect.objectContaining({
        draft: expect.objectContaining({ id: savedRecord.id }),
      }),
      "test-tab"
    )
  );

  fixture.write.mockClear();
  removeDraftBtn.focus();
  fireEvent.click(removeDraftBtn);

  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "移除已保存圖片" })
  );
  expect(screen.getByRole("button", { name: "僅選取草稿圖片" })).not.toBe(
    photoOnlyBtn
  );

  await waitFor(() =>
    expect(fixture.write).toHaveBeenLastCalledWith(
      "a",
      expect.objectContaining({ draft: null }),
      "test-tab"
    )
  );
  expect(
    fixture.write.mock.calls.some(([, state]) => state?.draft != null)
  ).toBe(false);

  fireEvent.click(screen.getByRole("button", { name: "今日" }));
  await screen.findByRole("button", { name: "查看／修正" });
  expect(screen.queryByText("有一份未儲存草稿")).not.toBeInTheDocument();

  // Re-open the saved meal, select and remove a draft photo, then discard without a confirmation prompt.
  fireEvent.click(screen.getByRole("button", { name: "查看／修正" }));
  fireEvent.click(
    await screen.findByRole("button", { name: "僅選取草稿圖片" })
  );
  fireEvent.click(await screen.findByRole("button", { name: "移除草稿圖片" }));
  await waitFor(() =>
    expect(fixture.write).toHaveBeenLastCalledWith(
      "a",
      expect.objectContaining({ draft: null }),
      "test-tab"
    )
  );

  fireEvent.click(screen.getByRole("button", { name: "放棄修改" }));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(screen.queryByText("放棄草稿")).not.toBeInTheDocument();
  await screen.findByRole("button", { name: "查看／修正" });
  expect(screen.queryByText("有一份未儲存草稿")).not.toBeInTheDocument();
});
