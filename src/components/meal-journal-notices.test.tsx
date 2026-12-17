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
import { demoFoodAnalysis } from "@/lib/providers/food-vision/demo";
import { newDraft, type MealDraft, type MealRecord } from "@/lib/meals/types";
import { normalizeJournalNote } from "@/lib/meals/journal-note";
import { provenance } from "@/test/provenance-fixture";
import { visibleMeals, type SyncState } from "@/lib/meals/outbox";
import type { LocalMeals } from "@/lib/meals/cache";

const fixture = vi.hoisted(() => ({
  callback: null as null | ((user: { uid: string; email: string }) => void),
  list: vi.fn(),
  state: vi.fn(),
  sync: vi.fn(),
  remove: vi.fn(),
  save: vi.fn(),
  read: vi.fn(),
  write: vi.fn(),
  snapshot: vi.fn(),
  clear: vi.fn(),
}));
vi.mock("@/lib/firebase/client", () => ({
  cloudConfigured: () => true,
  hasEmailLink: () => false,
  signOut: vi.fn(),
  firebaseAuth: () => ({ currentUser: { uid: "notice-user" } }),
  onAuthStateChanged: (_auth: unknown, callback: typeof fixture.callback) => {
    fixture.callback = callback;
    return () => {};
  },
}));
vi.mock("@/lib/meals/repository", () => ({
  RepositoryError: class extends Error {},
  MealRepository: class {
    list = fixture.list;
    state = fixture.state;
    sync = fixture.sync;
    delete = fixture.remove;
    save = fixture.save;
  },
}));
vi.mock("@/lib/meals/cache", () => ({
  draftTabId: () => "test-tab",
  prepareDraftTabId: async () => "test-tab",
  localMeals: {
    read: fixture.read,
    write: fixture.write,
    writeSnapshot: fixture.snapshot,
    clear: fixture.clear,
    listDrafts: async () => [],
    restoreDraft: vi.fn(),
  },
}));
vi.mock("./kcalcue-app", () => ({ KcalCueApp: () => null }));
vi.mock("./pwa-controls", () => ({ PwaControls: () => null }));
vi.mock("./firebase-account", () => ({ Account: () => null }));
import { MealJournal } from "./meal-journal";

const deleteNotice = "刪除已保留於本機，連線時自動同步。";
const pendingNotice = (count: number) =>
  `已保留本機修改，尚有 ${count} 項待同步。`;
const localAcknowledgement =
  /^(刪除已保留於本機，連線時自動同步。|已儲存到本機，連線時會自動同步。圖片不會保存到雲端。|已保留本機修改，尚有 \d+ 項待同步。)$/;
const storageNotice =
  "本機空間不足或儲存不可用，草稿未能保留。請先儲存到雲端。";
let state: SyncState;
let cache: LocalMeals;
const emptyState = (): SyncState => ({ remote: [], jobs: [], syncedAt: null });
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((finish, fail) => {
    resolve = finish;
    reject = fail;
  });
  return { promise, resolve, reject };
}
function record(name = "測試餐點"): MealRecord {
  return {
    ...newDraft(),
    userId: "notice-user",
    version: 1,
    mutationId: crypto.randomUUID(),
    updatedAt: new Date().toISOString(),
    items: [
      {
        ...createEditableFoodItems(demoFoodAnalysis.foods)[0],
        displayName: name,
      },
    ],
  };
}
async function start() {
  render(<MealJournal initialProviderMode="live" />);
  await act(async () => {
    fixture.callback!({ uid: "notice-user", email: "test@example.com" });
  });
  await waitFor(() => expect(fixture.state).toHaveBeenCalledTimes(2));
}
async function refresh() {
  const calls = fixture.state.mock.calls.length;
  await act(async () => {
    window.dispatchEvent(new Event("kcalcue-sync"));
  });
  await waitFor(() => expect(fixture.state).toHaveBeenCalledTimes(calls + 1));
}
async function confirmDialog(buttonName: string) {
  const dialog = await screen.findByRole("alertdialog");
  await act(async () => {
    fireEvent.click(within(dialog).getByRole("button", { name: buttonName }));
  });
}
async function removeMeal() {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "刪除" }));
  });
  await confirmDialog("確認刪除");
  await screen.findByText(localAcknowledgement);
  await screen.findByText(/1 項修改待同步/);
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const mock of [
    fixture.list,
    fixture.state,
    fixture.sync,
    fixture.remove,
    fixture.save,
    fixture.read,
    fixture.write,
    fixture.snapshot,
    fixture.clear,
  ])
    mock.mockReset();
  state = emptyState();
  cache = { records: [], draft: null, syncedAt: null };
  fixture.list.mockImplementation(async () =>
    visibleMeals(structuredClone(state))
  );
  fixture.state.mockImplementation(async () => structuredClone(state));
  fixture.sync.mockResolvedValue(undefined);
  fixture.read.mockImplementation(async () => structuredClone(cache));
  fixture.write.mockImplementation(async (_uid: string, value: LocalMeals) => {
    cache = structuredClone(value);
  });
  fixture.snapshot.mockImplementation(
    async (_uid: string, value: Pick<LocalMeals, "records" | "syncedAt">) => {
      cache = { ...cache, ...structuredClone(value) };
    }
  );
  fixture.clear.mockResolvedValue(undefined);
  fixture.remove.mockImplementation(async (meal: MealRecord) => {
    state.jobs.push({
      id: crypto.randomUUID(),
      kind: "delete",
      record: meal,
      expectedVersion: meal.version,
    });
  });
  fixture.save.mockImplementation(
    async (draft: MealDraft, mutationId: string, userId: string) => {
      const saved: MealRecord = {
        ...draft,
        mutationId,
        userId,
        updatedAt: new Date().toISOString(),
      };
      state.jobs.push({
        id: mutationId,
        kind: "save",
        record: saved,
        expectedVersion: draft.version,
      });
      return saved;
    }
  );
  localStorage.clear();
  history.replaceState(null, "", "/");
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    value: false,
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw new Error("No network allowed in notice tests");
    })
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("clears a delete's pending notice only after the durable acknowledgement snapshot has no jobs", async () => {
  state.remote = [record()];
  await start();
  await removeMeal();
  Object.defineProperty(navigator, "onLine", { value: true });
  const acknowledged = deferred<SyncState>();
  fixture.state.mockImplementationOnce(() => acknowledged.promise);
  await refresh();
  expect(fixture.sync).toHaveBeenCalledOnce();
  // Resolving sync alone is not evidence that every durable job was acknowledged.
  expect(screen.getByText(localAcknowledgement)).toBeVisible();
  state = { ...emptyState(), syncedAt: new Date().toISOString() };
  await act(async () => {
    acknowledged.resolve(state);
  });
  await waitFor(() =>
    expect(document.querySelector(".journal-notice")).not.toBeInTheDocument()
  );
  expect(screen.queryByText(/項修改待同步/)).not.toBeInTheDocument();
});

it.each([undefined, "conflict"])(
  "keeps the local notice when durable jobs remain, including error %s",
  async (error) => {
    state.remote = [record()];
    await start();
    await removeMeal();
    state.jobs[0].error = error;
    state.syncedAt = new Date().toISOString();
    Object.defineProperty(navigator, "onLine", { value: true });
    await refresh();
    expect(fixture.sync).toHaveBeenCalledOnce();
    expect(screen.getByText(pendingNotice(1))).toBeVisible();
    expect(screen.getByText(/1 項修改待同步/)).toBeVisible();
  }
);

it("preserves an unrelated local storage error after a current empty durable snapshot", async () => {
  fixture.snapshot.mockRejectedValueOnce(new Error("Storage full"));
  await start();
  await screen.findByText(storageNotice);
  state = { ...emptyState(), syncedAt: new Date().toISOString() };
  await refresh();
  expect(screen.getByText(storageNotice)).toBeVisible();
});

it("keeps a blocked cloud save journal note and retries that same mutation", async () => {
  const items = createEditableFoodItems(demoFoodAnalysis.foods);
  cache.draft = {
    ...newDraft(),
    mode: "live",
    analysis: demoFoodAnalysis,
    analysisProvenance: provenance,
    items,
    originalItems: structuredClone(items),
    calorieCorrection: { kcal: 650, source: "user" },
    journalNote: "舊備註",
  };
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    value: true,
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ online: true }))
  );
  fixture.sync.mockImplementation(async (_uid: string, retry?: boolean) => {
    const job = state.jobs[0];
    if (!job) return;
    if (retry) {
      state.remote = [{ ...job.record, version: job.record.version + 1 }];
      state.jobs = [];
      state.syncedAt = new Date().toISOString();
      return;
    }
    if (!job.error) job.error = "invalid_request";
  });
  await start();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "繼續草稿" }));
  });
  const note = screen.getByLabelText("餐點備註（選填）");
  expect(note).toHaveValue("舊備註");
  fireEvent.change(note, { target: { value: "更新後備註" } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "儲存餐點" }));
  });
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("未能儲存到雲端");
  expect(alert).toHaveTextContent("請檢查食物名稱、份量及日期時間");
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "重試儲存" })).toBeEnabled()
  );
  expect(screen.getByRole("heading", { name: "新餐點草稿" })).toBeVisible();
  expect(screen.getByRole("button", { name: "儲存餐點" })).toBeVisible();
  expect(screen.queryByText(/已儲存到本機/)).not.toBeInTheDocument();
  expect(screen.queryByText(/尚有 \d+ 項待同步/)).not.toBeInTheDocument();
  const mutationId = fixture.save.mock.calls[0][1];
  const submitted = fixture.save.mock.calls[0][0] as MealDraft;
  expect(submitted.journalNote).toBe("更新後備註");
  expect(submitted.calorieCorrection).toEqual({ kcal: 650, source: "user" });
  expect(submitted.analysis).toEqual(demoFoodAnalysis);
  expect(submitted.analysisProvenance).toEqual(provenance);
  expect(submitted.originalItems).toEqual(items);
  await waitFor(() =>
    expect(cache.draft?.pendingMutation?.id).toBe(mutationId)
  );
  expect(cache.draft?.journalNote).toBe("更新後備註");
  expect(fixture.save).toHaveBeenCalledOnce();

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "重試儲存" }));
  });
  await screen.findByRole("heading", { name: "今日飲食" });
  await waitFor(() => {
    expect(document.querySelector(".journal-notice")).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("");
    expect(screen.getByRole("alert")).toHaveClass("sr-only");
  });
  expect(fixture.save).toHaveBeenCalledOnce();
  expect(fixture.sync).toHaveBeenCalledWith("notice-user", true);
  await waitFor(() => expect(cache.draft).toBeNull());
  expect(screen.getByText("更新後備註")).toBeVisible();
});

it("sends an explicit journal-note clear through the existing save path", async () => {
  const meal = record("有備註餐點");
  meal.journalNote = "要清除嘅備註";
  state.remote = [meal];
  fixture.save.mockImplementationOnce(
    async (draft: MealDraft, mutationId: string, userId: string) => {
      const saved: MealRecord = {
        ...draft,
        mutationId,
        userId,
        journalNote:
          "journalNote" in draft
            ? normalizeJournalNote(draft.journalNote ?? "")
            : meal.journalNote,
        updatedAt: new Date().toISOString(),
      };
      state.jobs.push({
        id: mutationId,
        kind: "save",
        record: saved,
        expectedVersion: draft.version,
      });
      return saved;
    }
  );

  await start();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "查看／修正" }));
  });
  const note = screen.getByLabelText("餐點備註（選填）");
  expect(note).toHaveValue("要清除嘅備註");
  fireEvent.change(note, { target: { value: "" } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "離線儲存餐點" }));
  });

  expect((fixture.save.mock.calls[0][0] as MealDraft).journalNote).toBe("");
  expect(state.jobs[0].record.journalNote).toBeNull();
  expect(screen.queryByText("要清除嘅備註")).not.toBeInTheDocument();
});

it("does not claim an acknowledged delete is pending when another meal has a blocked save", async () => {
  state.remote = [record("已刪除餐點")];
  await start();
  await removeMeal();
  const otherMeal = record("另一筆待處理餐點");
  state = {
    remote: [],
    syncedAt: new Date().toISOString(),
    jobs: [
      {
        id: otherMeal.mutationId,
        kind: "save",
        record: otherMeal,
        expectedVersion: 1,
        error: "conflict",
      },
    ],
  };
  await refresh();
  expect(screen.queryByText(deleteNotice)).not.toBeInTheDocument();
  expect(screen.getByText(pendingNotice(1))).toBeVisible();
  expect(
    screen.getByRole("heading", { name: "另一筆待處理餐點" })
  ).toBeVisible();
  expect(
    screen.getByRole("button", { name: "保留修改為新餐點草稿" })
  ).toBeVisible();
});

it("preserves an operation error when no pending jobs exist", async () => {
  state.remote = [record()];
  fixture.remove.mockRejectedValueOnce(new Error("Local delete failed"));
  await start();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "刪除" }));
  });
  await confirmDialog("確認刪除");
  const message = "未能完成操作，請檢查網絡後再試。已保留的修改不會被清除。";
  await screen.findByText(message);
  await refresh();
  expect(screen.getByText(message)).toBeVisible();
});

it("clears a saved meal's local acknowledgement after its durable job is gone", async () => {
  cache.draft = {
    ...newDraft(),
    items: createEditableFoodItems(demoFoodAnalysis.foods),
  };
  await start();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "繼續草稿" }));
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "離線儲存餐點" }));
  });
  await screen.findByText(localAcknowledgement);
  await screen.findByText(/1 項修改待同步/);
  state = { remote: [state.jobs[0].record], jobs: [], syncedAt: null };
  await refresh();
  await waitFor(() =>
    expect(document.querySelector(".journal-notice")).not.toBeInTheDocument()
  );
  expect(fixture.save).toHaveBeenCalledOnce();
});

it("keeps clear-all acknowledgement until every delete job is gone", async () => {
  state.remote = [record("第一餐"), record("第二餐")];
  await start();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "帳戶與安裝" }));
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "清除全部記錄" }));
  });
  await confirmDialog("確認清除");
  await screen.findByText(localAcknowledgement);
  await screen.findByText(/2 項修改待同步/);
  expect(fixture.remove).toHaveBeenCalledTimes(2);
  state = {
    ...state,
    remote: [],
    jobs: state.jobs.slice(1),
    syncedAt: new Date().toISOString(),
  };
  await refresh();
  expect(screen.getByText(localAcknowledgement)).toBeVisible();
  expect(screen.getByText(/1 項修改待同步/)).toBeVisible();
  state = emptyState();
  await refresh();
  await waitFor(() =>
    expect(document.querySelector(".journal-notice")).not.toBeInTheDocument()
  );
});

it("does not let a stale empty snapshot clear a newer pending delete notice", async () => {
  state.remote = [record()];
  const original = structuredClone(state);
  const oldRead = deferred<SyncState>(),
    newRead = deferred<SyncState>();
  fixture.state
    .mockResolvedValueOnce(original)
    .mockImplementationOnce(() => oldRead.promise)
    .mockImplementationOnce(() => newRead.promise);
  await start();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "刪除" }));
  });
  await confirmDialog("確認刪除");
  await screen.findByText(deleteNotice);
  await act(async () => {
    oldRead.resolve(original);
  });
  await waitFor(() => expect(fixture.state).toHaveBeenCalledTimes(3));
  expect(screen.getByText(deleteNotice)).toBeVisible();
  await act(async () => {
    newRead.resolve(structuredClone(state));
  });
  expect(screen.getByText(pendingNotice(1))).toBeVisible();
  expect(screen.getByText(/1 項修改待同步/)).toBeVisible();
});

it("does not let A's delayed empty snapshot clear B's newer local acknowledgement", async () => {
  state.remote = [record("A 的餐點")];
  await start();
  const oldA = deferred<SyncState>(),
    currentB = deferred<SyncState>();
  const bMeal = { ...record("B 的餐點"), userId: "notice-b" };
  const bState: SyncState = { remote: [bMeal], jobs: [], syncedAt: null };
  let bReads = 0;
  fixture.state.mockImplementation((uid: string) => {
    if (uid === "notice-user") return oldA.promise;
    return ++bReads === 1
      ? Promise.resolve(structuredClone(bState))
      : currentB.promise;
  });
  fixture.list.mockImplementation(async (uid: string) =>
    visibleMeals(uid === "notice-b" ? bState : state)
  );
  fixture.read.mockResolvedValue({ records: [], draft: null, syncedAt: null });
  fixture.remove.mockImplementation(async (meal: MealRecord) => {
    bState.jobs.push({
      id: crypto.randomUUID(),
      kind: "delete",
      record: meal,
      expectedVersion: meal.version,
    });
  });
  await refresh();
  await act(async () => {
    fixture.callback!({ uid: "notice-b", email: "b@example.com" });
  });
  await screen.findByRole("heading", { name: "B 的餐點" });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "刪除" }));
  });
  await confirmDialog("確認刪除");
  await screen.findByText(deleteNotice);
  expect(bState.jobs).toHaveLength(1);
  await act(async () => {
    oldA.resolve(emptyState());
  });
  await waitFor(() => expect(bReads).toBe(2));
  // B's current read is still pending; the empty A snapshot cannot clear its notice.
  expect(screen.getByText(deleteNotice)).toBeVisible();
  await act(async () => {
    currentB.resolve(structuredClone(bState));
  });
  expect(screen.getByText(pendingNotice(1))).toBeVisible();
  expect(screen.getByText(/1 項修改待同步/)).toBeVisible();
  expect(
    screen.queryByRole("heading", { name: "A 的餐點" })
  ).not.toBeInTheDocument();
});

it("keeps a dismissed local acknowledgement closed when pending state refreshes", async () => {
  state.remote = [record()];
  await start();
  await removeMeal();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "關閉訊息" }));
  });
  expect(document.querySelector(".journal-notice")).not.toBeInTheDocument();
  await refresh();
  expect(document.querySelector(".journal-notice")).not.toBeInTheDocument();
  expect(screen.getByText(/1 項修改待同步/)).toBeVisible();
});

it("clears the pending notice immediately when a coalesced refresh arrives during reconnection sync", async () => {
  cache.draft = {
    ...newDraft(),
    items: createEditableFoodItems(demoFoodAnalysis.foods),
  };
  await start();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "繼續草稿" }));
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "離線儲存餐點" }));
  });
  await screen.findByText(localAcknowledgement);
  await screen.findByText(/1 項修改待同步/);

  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    value: true,
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ online: true }))
  );
  const firstSync = deferred<void>();
  const followUpSync = deferred<void>();
  fixture.sync
    .mockImplementationOnce(async () => {
      await firstSync.promise;
      state = {
        remote: [{ ...state.jobs[0].record, version: 1 }],
        jobs: [],
        syncedAt: new Date().toISOString(),
      };
    })
    .mockImplementationOnce(() => followUpSync.promise);

  await act(async () => {
    window.dispatchEvent(new Event("online"));
  });
  await waitFor(() => expect(fixture.sync).toHaveBeenCalledTimes(1));

  // Another refresh trigger during the active sync must not drop its cleanup.
  await act(async () => {
    window.dispatchEvent(new Event("kcalcue-sync"));
  });
  await act(async () => {
    firstSync.resolve();
  });

  await waitFor(() =>
    expect(document.querySelector(".journal-notice")).not.toBeInTheDocument()
  );
  expect(screen.queryByText(/項修改待同步/)).not.toBeInTheDocument();
  expect(screen.getByText(/已同步/)).toBeVisible();
  await waitFor(() => expect(fixture.sync).toHaveBeenCalledTimes(2));
  await act(async () => {
    followUpSync.resolve();
  });
});

it("does not let a late or failed status probe revert the status bar to offline after sync succeeds", async () => {
  cache.draft = {
    ...newDraft(),
    items: createEditableFoodItems(demoFoodAnalysis.foods),
  };
  await start();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "繼續草稿" }));
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "離線儲存餐點" }));
  });
  await screen.findByText(/離線中 · 修改會保留，重連後自動同步/);
  await screen.findByText(localAcknowledgement);

  const statusProbe = deferred<Response>();
  const signals: AbortSignal[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return statusProbe.promise;
    })
  );
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    value: true,
  });
  fixture.sync.mockImplementationOnce(async () => {
    state = {
      remote: [{ ...state.jobs[0].record, version: 1 }],
      jobs: [],
      syncedAt: new Date().toISOString(),
    };
  });

  await act(async () => {
    window.dispatchEvent(new Event("online"));
  });
  await waitFor(() =>
    expect(document.querySelector(".journal-notice")).not.toBeInTheDocument()
  );
  expect(screen.getByText(/已同步/)).toBeVisible();
  expect(signals[0]?.aborted).toBe(true);

  await act(async () => {
    statusProbe.reject(new TypeError("probe timed out"));
  });
  expect(screen.getByText(/已同步/)).toBeVisible();
  expect(
    screen.queryByText(/離線中 · 修改會保留，重連後自動同步/)
  ).not.toBeInTheDocument();
});

it("clears a prior sync error when a subsequent online save succeeds", async () => {
  cache.draft = {
    ...newDraft(),
    items: createEditableFoodItems(demoFoodAnalysis.foods),
  };
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    value: true,
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ online: true }))
  );
  fixture.sync.mockRejectedValueOnce(new TypeError("network failed"));

  await start();
  await screen.findByText(
    "未能完成操作，請檢查網絡後再試。已保留的修改不會被清除。"
  );
  expect(screen.getByText(/離線中 · 修改會保留，重連後自動同步/)).toBeVisible();

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "繼續草稿" }));
  });
  const trailingRefresh = deferred<void>();
  fixture.sync
    .mockImplementationOnce(async () => {
      const job = state.jobs[0];
      state = {
        remote: [{ ...job.record, version: job.expectedVersion + 1 }],
        jobs: [],
        syncedAt: new Date().toISOString(),
      };
    })
    .mockImplementationOnce(() => trailingRefresh.promise);

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "離線儲存餐點" }));
  });
  await waitFor(() =>
    expect(document.querySelector(".journal-notice")).not.toBeInTheDocument()
  );
  expect(screen.getByText(/已同步/)).toBeVisible();
  await act(async () => {
    trailingRefresh.resolve();
  });
});

it("clears a pending-logout notice once queued changes finish syncing", async () => {
  state.remote = [record()];
  await start();
  await removeMeal();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "帳戶與安裝" }));
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "登出並清除本機資料" }));
  });
  const logoutNotice =
    "仍有待同步或衝突的修改。請先連線完成同步或處理衝突，再登出。";
  await screen.findByText(logoutNotice);

  await refresh();
  expect(screen.getByText(logoutNotice)).toBeVisible();

  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    value: true,
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ online: true }))
  );
  state = { remote: [], jobs: [], syncedAt: new Date().toISOString() };
  await refresh();
  await waitFor(() =>
    expect(document.querySelector(".journal-notice")).not.toBeInTheDocument()
  );
});

it("confirms deletion through the in-app dialog without calling native window.confirm", async () => {
  const nativeConfirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  state.remote = [record("可刪除餐點")];
  await start();

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "刪除" }));
  });
  const dialog = await screen.findByRole("alertdialog");
  const shell = document.querySelector(".journal-shell");
  expect(dialog).toHaveTextContent("刪除這餐？連線後會同步刪除。");
  expect(shell).toHaveAttribute("inert");
  expect(shell).toHaveAttribute("aria-hidden", "true");
  expect(nativeConfirm).not.toHaveBeenCalled();

  await act(async () => {
    fireEvent.keyDown(window, { key: "Escape" });
  });
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  expect(shell).not.toHaveAttribute("inert");
  expect(shell).not.toHaveAttribute("aria-hidden");
  expect(fixture.remove).not.toHaveBeenCalled();
  expect(screen.getByRole("heading", { name: "可刪除餐點" })).toBeVisible();

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "刪除" }));
  });
  const secondDialog = await screen.findByRole("alertdialog");
  await act(async () => {
    fireEvent.click(within(secondDialog).getByRole("button", { name: "取消" }));
  });
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  expect(fixture.remove).not.toHaveBeenCalled();

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "刪除" }));
  });
  await confirmDialog("確認刪除");
  await screen.findByText(localAcknowledgement);
  expect(fixture.remove).toHaveBeenCalledOnce();
  expect(nativeConfirm).not.toHaveBeenCalled();
});

it("keeps an untouched saved meal clean even if background sync updates that record", async () => {
  const meal = record("已儲存午餐");
  state.remote = [meal];
  await start();

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "查看／修正" }));
  });
  await screen.findByRole("heading", { name: "修正餐點" });

  // Another device updates the same meal while the user is only viewing it.
  state = {
    remote: [
      { ...meal, version: meal.version + 1, journalNote: "另一部裝置更新" },
    ],
    jobs: [],
    syncedAt: new Date().toISOString(),
  };
  await refresh();

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "今日" }));
  });
  await screen.findByRole("heading", { name: "今日飲食" });
  expect(screen.queryByText("有一份未儲存草稿")).not.toBeInTheDocument();

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "新增" }));
  });
  await screen.findByRole("heading", { name: "新餐點草稿" });
});

it("does not leave an unsaved draft banner after viewing a saved meal without edits", async () => {
  const meal = record("已儲存午餐");
  state.remote = [meal];
  await start();

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "查看／修正" }));
  });
  await screen.findByRole("heading", { name: "修正餐點" });
  expect(fixture.write).not.toHaveBeenCalled();

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "今日" }));
  });
  await screen.findByRole("heading", { name: "今日飲食" });
  expect(screen.queryByText("有一份未儲存草稿")).not.toBeInTheDocument();

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "新增" }));
  });
  await screen.findByRole("heading", { name: "新餐點草稿" });

  // Editing a saved meal still retains the draft banner and asks before discarding.
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "放棄修改" }));
  });
  await confirmDialog("確認放棄");
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "查看／修正" }));
  });
  const note = screen.getByLabelText("餐點備註（選填）");
  fireEvent.change(note, { target: { value: "有修改過" } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "今日" }));
  });
  expect(screen.getByText("有一份未儲存草稿")).toBeVisible();
});

it("keeps notice live regions mounted while empty and announces deduplicated job.error sync failures assertively", async () => {
  const mealA = record("叉燒飯");
  const mealB = record("凍檸茶");
  state.remote = [mealA, mealB];
  await start();

  const noticeRegion = screen.getByRole("region", { name: "系統通知" });
  const politeSlot = within(noticeRegion).getByRole("status");
  const assertiveSlot = within(noticeRegion).getByRole("alert");

  expect(document.querySelector(".journal-notice")).not.toBeInTheDocument();
  expect(politeSlot).toHaveAttribute("aria-live", "polite");
  expect(politeSlot).toHaveAttribute("aria-atomic", "true");
  expect(politeSlot).toHaveClass("sr-only");
  expect(politeSlot).toHaveTextContent("");

  expect(assertiveSlot).toHaveAttribute("aria-live", "assertive");
  expect(assertiveSlot).toHaveAttribute("aria-atomic", "true");
  expect(assertiveSlot).toHaveClass("sr-only");
  expect(assertiveSlot).toHaveTextContent("");

  // Populate two failed sync jobs (plus one duplicate record.id that must be deduplicated)
  state = {
    remote: [],
    syncedAt: new Date().toISOString(),
    jobs: [
      {
        id: "job-a-1",
        kind: "save",
        record: mealA,
        expectedVersion: 1,
        error: "conflict",
      },
      {
        id: "job-a-2",
        kind: "save",
        record: mealA,
        expectedVersion: 1,
        error: "conflict",
      },
      {
        id: "job-b-1",
        kind: "save",
        record: mealB,
        expectedVersion: 1,
        error: "invalid_request",
      },
    ],
  };

  await refresh();

  // The same persistent assertive DOM node announces both deduplicated sync errors once
  expect(within(noticeRegion).getByRole("alert")).toBe(assertiveSlot);
  expect(assertiveSlot).toHaveClass("sr-only");
  expect(assertiveSlot.textContent).toContain("叉燒飯");
  expect(assertiveSlot.textContent).toContain("凍檸茶");
  expect(assertiveSlot.textContent?.match(/叉燒飯/g)).toHaveLength(1);
});
