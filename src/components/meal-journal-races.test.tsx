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
import { visibleMeals, type SyncState } from "@/lib/meals/outbox";
import type { LocalMeals } from "@/lib/meals/cache";
import { provenance } from "@/test/provenance-fixture";

const fixture = vi.hoisted(() => ({
  callback: null as
    null | ((user: { uid: string; email: string } | null) => void),
  uid: "a",
  emailLink: false,
  completeEmailLink: vi.fn(),
  list: vi.fn(),
  state: vi.fn(),
  sync: vi.fn(),
  save: vi.fn(),
  remove: vi.fn(),
  discard: vi.fn(),
  read: vi.fn(),
  write: vi.fn(),
  snapshot: vi.fn(),
  savedDrafts: vi.fn(),
  restoreDraft: vi.fn(),
  clear: vi.fn(),
  clearSync: vi.fn(),
  signOut: vi.fn(),
  photoFetch: vi.fn(),
  preparePhoto: vi.fn(),
  beforeUpdate: null as null | (() => Promise<void>),
  draftChange: null as
    | null
    | ((
        change: Pick<
          MealDraft,
          "items" | "analysis" | "analysisProvenance" | "mode"
        > & {
          unitPortionMemory?: MealDraft["unitPortionMemory"];
        }
      ) => void),
}));
vi.mock("@/lib/firebase/client", () => ({
  cloudConfigured: () => true,
  hasEmailLink: () => fixture.emailLink,
  completeEmailLink: fixture.completeEmailLink,
  googleLogin: vi.fn(),
  sendEmailLink: vi.fn(),
  signOut: fixture.signOut,
  authorizedFetch: fixture.photoFetch,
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
    sync = fixture.sync;
    save = fixture.save;
    delete = fixture.remove;
    discardPending = fixture.discard;
  },
}));
vi.mock("@/lib/meals/outbox", async (original) => ({
  ...(await original<typeof import("@/lib/meals/outbox")>()),
  clearSyncState: fixture.clearSync,
}));
vi.mock("@/lib/meals/cache", () => ({
  draftTabId: () => "test-tab",
  prepareDraftTabId: async () => "test-tab",
  localMeals: {
    read: fixture.read,
    write: fixture.write,
    writeSnapshot: fixture.snapshot,
    clear: fixture.clear,
    listDrafts: fixture.savedDrafts,
    restoreDraft: fixture.restoreDraft,
  },
}));
vi.mock("@/lib/meals/photo", async (original) => ({
  ...(await original<typeof import("@/lib/meals/photo")>()),
  preparePhoto: fixture.preparePhoto,
}));
vi.mock("./kcalcue-app", () => ({
  KcalCueApp: ({
    initialDraft,
    onDraftChange,
    onPhotoSelected,
  }: {
    initialDraft: MealDraft;
    onDraftChange: NonNullable<typeof fixture.draftChange>;
    onPhotoSelected: (file: File) => void;
  }) => {
    fixture.draftChange = onDraftChange;
    return (
      <div
        data-testid="editor-meal"
        data-created-at={initialDraft.createdAt ?? "unknown"}
      >
        {initialDraft.items[0]?.displayName}
        <button
          type="button"
          onClick={() =>
            onPhotoSelected(
              new File(["private-a"], "a.jpg", { type: "image/jpeg" })
            )
          }
        >
          選擇測試照片
        </button>
      </div>
    );
  },
}));
vi.mock("./pwa-controls", () => ({
  PwaControls: ({ beforeUpdate }: { beforeUpdate: () => Promise<void> }) => {
    fixture.beforeUpdate = beforeUpdate;
    return null;
  },
}));
import { MealJournal } from "./meal-journal";
import { RepositoryError } from "@/lib/meals/repository";

const states = new Map<string, SyncState>();
const caches = new Map<string, LocalMeals>();
const emptySync = (): SyncState => ({ remote: [], jobs: [], syncedAt: null });
const emptyCache = (): LocalMeals => ({
  records: [],
  draft: null,
  syncedAt: null,
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}
function record(uid: string, name = `meal-${uid}`): MealRecord {
  return {
    ...newDraft(),
    userId: uid,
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
async function signIn(uid: string) {
  fixture.uid = uid;
  await act(async () => {
    fixture.callback!({ uid, email: `${uid}@example.com` });
  });
}
function conflict(meal: MealRecord) {
  states.set(meal.userId, {
    remote: [],
    syncedAt: null,
    jobs: [
      {
        id: meal.mutationId,
        kind: "save",
        record: meal,
        expectedVersion: 0,
        error: "conflict",
      },
    ],
  });
}
async function startConflictRecovery(meal: MealRecord) {
  conflict(meal);
  render(<MealJournal initialProviderMode="live" />);
  await signIn(meal.userId);
  const button = await screen.findByRole("button", {
    name: "保留修改為新餐點草稿",
  });
  await waitFor(() => expect(button).toBeEnabled());
  const write = deferred<void>();
  fixture.write.mockImplementationOnce(
    async (uid: string, value: LocalMeals) => {
      await write.promise;
      caches.set(uid, structuredClone(value));
    }
  );
  await act(async () => {
    fireEvent.click(button);
  });
  await waitFor(() =>
    expect(
      fixture.write.mock.calls.some(
        ([, value]) =>
          value.draft?.items[0]?.displayName === meal.items[0].displayName
      )
    ).toBe(true)
  );
  return write;
}

beforeEach(() => {
  states.clear();
  caches.clear();
  fixture.uid = "a";
  fixture.emailLink = false;
  fixture.beforeUpdate = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const mock of [
    fixture.list,
    fixture.state,
    fixture.sync,
    fixture.save,
    fixture.remove,
    fixture.discard,
    fixture.read,
    fixture.write,
    fixture.snapshot,
    fixture.savedDrafts,
    fixture.restoreDraft,
    fixture.clear,
    fixture.clearSync,
    fixture.signOut,
    fixture.photoFetch,
    fixture.completeEmailLink,
    fixture.preparePhoto,
  ])
    mock.mockReset();
  fixture.list.mockImplementation(async (uid: string) =>
    visibleMeals(structuredClone(states.get(uid) ?? emptySync()))
  );
  fixture.state.mockImplementation(async (uid: string) =>
    structuredClone(states.get(uid) ?? emptySync())
  );
  fixture.sync.mockResolvedValue(undefined);
  fixture.read.mockImplementation(async (uid: string) =>
    structuredClone(caches.get(uid) ?? emptyCache())
  );
  fixture.write.mockImplementation(async (uid: string, value: LocalMeals) => {
    caches.set(uid, structuredClone(value));
  });
  fixture.snapshot.mockImplementation(
    async (uid: string, value: Pick<LocalMeals, "records" | "syncedAt">) => {
      caches.set(uid, {
        ...structuredClone(caches.get(uid) ?? emptyCache()),
        ...structuredClone(value),
      });
    }
  );
  fixture.savedDrafts.mockResolvedValue([]);
  fixture.clear.mockImplementation(async (uid: string) => {
    caches.delete(uid);
  });
  fixture.discard.mockResolvedValue(undefined);
  fixture.clearSync.mockResolvedValue(undefined);
  fixture.signOut.mockResolvedValue(undefined);
  fixture.completeEmailLink.mockRejectedValue(
    new Error("unexpected email-link completion")
  );
  localStorage.clear();
  history.replaceState(null, "", "/");
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    value: false,
  });
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: {
      request: async (_name: string, operation: () => Promise<unknown>) =>
        operation(),
    },
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("reads a private photo only in History and removes its URL on account change", async () => {
  const meal = {
    ...record("a", "photo-meal"),
    photoRef: {
      attachmentId: "461fe664-d9c7-4fc2-8ea3-c641954838c6",
      generation: "1837167347458867",
      contentType: "image/jpeg" as const,
      width: 640,
      height: 480,
      byteSize: 3,
    },
  };
  states.set("a", { ...emptySync(), remote: [meal] });
  const createUrl = vi.fn().mockReturnValue("blob:account-a-photo");
  const revokeUrl = vi.fn();
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    value: createUrl,
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    value: revokeUrl,
  });
  fixture.photoFetch.mockResolvedValue(
    new Response(new Blob([new Uint8Array([0xff, 0xd8, 0xff])]), {
      headers: { "Content-Type": "image/jpeg" },
    })
  );
  render(<MealJournal initialProviderMode="live" />);
  await signIn("a");
  await screen.findByRole("heading", { name: "photo-meal" });
  expect(fixture.photoFetch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "歷史" }));
  expect(fixture.photoFetch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "查看餐點附圖" }));
  expect(await screen.findByRole("img", { name: "餐點附圖" })).toHaveAttribute(
    "src",
    "blob:account-a-photo"
  );
  await signIn("b");
  await screen.findByRole("heading", { name: "尚未確認歷史記錄" });
  expect(revokeUrl).toHaveBeenCalledWith("blob:account-a-photo");
  expect(
    screen.queryByRole("img", { name: "餐點附圖" })
  ).not.toBeInTheDocument();
});

it("persists a journal note in the scoped draft cache and restores it after remount", async () => {
  const meal = {
    ...newDraft(),
    items: createEditableFoodItems(demoFoodAnalysis.foods),
    journalNote: "初稿備註",
  };
  caches.set("a", { ...emptyCache(), draft: meal });

  render(<MealJournal initialProviderMode="live" />);
  await signIn("a");
  fireEvent.click(await screen.findByRole("button", { name: "繼續草稿" }));
  const note = screen.getByLabelText("餐點備註（選填）");
  expect(note).toHaveValue("初稿備註");
  fireEvent.change(note, { target: { value: "更新後草稿備註" } });
  await waitFor(() =>
    expect(caches.get("a")?.draft?.journalNote).toBe("更新後草稿備註")
  );

  cleanup();
  history.replaceState(null, "", "/#today");
  render(<MealJournal initialProviderMode="live" />);
  await signIn("a");
  fireEvent.click(await screen.findByRole("button", { name: "繼續草稿" }));
  expect(screen.getByLabelText("餐點備註（選填）")).toHaveValue(
    "更新後草稿備註"
  );
});

it("does not expose the previous account journal note while another account loads", async () => {
  const privateMeal = {
    ...record("a", "private-a"),
    journalNote: "只屬於 A 嘅私人備註",
  };
  states.set("a", {
    ...emptySync(),
    remote: [privateMeal],
    syncedAt: "2026-10-07T00:00:00.000Z",
  });
  states.set("b", {
    ...emptySync(),
    remote: [],
    syncedAt: "2026-10-07T00:00:00.000Z",
  });

  render(<MealJournal initialProviderMode="live" />);
  await signIn("a");
  expect(await screen.findByText("只屬於 A 嘅私人備註")).toBeVisible();

  await signIn("b");
  await screen.findByRole("heading", { name: "今日未有記錄" });
  expect(screen.queryByText("只屬於 A 嘅私人備註")).not.toBeInTheDocument();
  expect(
    screen.queryByRole("heading", { name: "private-a" })
  ).not.toBeInTheDocument();
});

it("does not offer another account a failed photo retry or retain its source file", async () => {
  caches.set("a", { ...emptyCache(), draft: newDraft() });
  caches.set("b", { ...emptyCache(), draft: newDraft() });
  fixture.preparePhoto.mockRejectedValueOnce(new Error("decode failed"));
  render(<MealJournal initialProviderMode="live" />);
  await signIn("a");
  fireEvent.click(await screen.findByRole("button", { name: "繼續草稿" }));
  fireEvent.click(screen.getByRole("button", { name: "選擇測試照片" }));
  expect(
    await screen.findByRole("button", { name: "重試照片處理" })
  ).toBeInTheDocument();
  await signIn("b");
  await screen.findByRole("heading", { name: "新餐點草稿" });
  expect(
    screen.queryByRole("button", { name: "重試照片處理" })
  ).not.toBeInTheDocument();
  expect(
    screen.queryByText(
      "照片壓縮未完成，原相只保留於本次頁面。可重試或移除草稿圖片。"
    )
  ).not.toBeInTheDocument();
});

it("drops a guest photo retry when the signed-in account already has a different draft", async () => {
  caches.set("guest", { ...emptyCache(), draft: newDraft() });
  caches.set("b", { ...emptyCache(), draft: newDraft() });
  fixture.preparePhoto.mockRejectedValueOnce(new Error("decode failed"));
  render(<MealJournal initialProviderMode="live" />);
  await act(async () => {
    fixture.callback!(null);
  });
  fireEvent.click(await screen.findByRole("button", { name: "繼續草稿" }));
  fireEvent.click(screen.getByRole("button", { name: "選擇測試照片" }));
  expect(
    await screen.findByRole("button", { name: "重試照片處理" })
  ).toBeInTheDocument();
  await signIn("b");
  await screen.findByRole("heading", { name: "新餐點草稿" });
  expect(
    screen.queryByRole("button", { name: "重試照片處理" })
  ).not.toBeInTheDocument();
});

it("keeps a guest photo retry when its draft is carried into an empty signed-in account", async () => {
  const guestDraft = newDraft();
  caches.set("guest", { ...emptyCache(), draft: guestDraft });
  fixture.preparePhoto.mockRejectedValueOnce(new Error("decode failed"));
  render(<MealJournal initialProviderMode="live" />);
  await act(async () => {
    fixture.callback!(null);
  });
  fireEvent.click(await screen.findByRole("button", { name: "繼續草稿" }));
  fireEvent.click(screen.getByRole("button", { name: "選擇測試照片" }));
  expect(
    await screen.findByRole("button", { name: "重試照片處理" })
  ).toBeInTheDocument();
  await signIn("b");
  expect(
    await screen.findByRole("button", { name: "重試照片處理" })
  ).toBeInTheDocument();
  expect(caches.get("b")?.draft?.id).toBe(guestDraft.id);
});

it("does not complete a guest photo into an existing account draft with the same meal ID", async () => {
  const sharedId = crypto.randomUUID();
  caches.set("guest", {
    ...emptyCache(),
    draft: { ...newDraft(), id: sharedId },
  });
  caches.set("b", { ...emptyCache(), draft: { ...newDraft(), id: sharedId } });
  const decode = deferred<Blob>();
  fixture.preparePhoto.mockReturnValueOnce(decode.promise);
  render(<MealJournal initialProviderMode="live" />);
  await act(async () => {
    fixture.callback!(null);
  });
  fireEvent.click(await screen.findByRole("button", { name: "繼續草稿" }));
  fireEvent.click(screen.getByRole("button", { name: "選擇測試照片" }));
  expect(await screen.findByText("正在準備壓縮照片…")).toBeInTheDocument();
  await signIn("b");
  await screen.findByRole("heading", { name: "新餐點草稿" });
  await act(async () => {
    decode.resolve(new Blob(["guest-jpeg"], { type: "image/jpeg" }));
  });
  await waitFor(() => expect(caches.get("b")?.draft?.id).toBe(sharedId));
  expect(caches.get("b")?.draft?.photo).toBeUndefined();
  expect(
    fixture.write.mock.calls.some(
      ([uid, value]) => uid === "b" && value.draft?.photo
    )
  ).toBe(false);
});

it("drops a signed-in photo retry after cross-tab logout before another account adopts a guest draft", async () => {
  caches.set("guest", { ...emptyCache(), draft: newDraft() });
  caches.set("a", { ...emptyCache(), draft: newDraft() });
  fixture.preparePhoto.mockRejectedValueOnce(new Error("decode failed"));
  render(<MealJournal initialProviderMode="live" />);
  await signIn("a");
  fireEvent.click(await screen.findByRole("button", { name: "繼續草稿" }));
  fireEvent.click(screen.getByRole("button", { name: "選擇測試照片" }));
  expect(
    await screen.findByRole("button", { name: "重試照片處理" })
  ).toBeInTheDocument();
  const logoutCleanup = deferred<void>();
  fixture.clear.mockImplementationOnce(async (uid: string) => {
    expect(uid).toBe("a");
    await logoutCleanup.promise;
    caches.delete(uid);
  });
  await act(async () => {
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "kcalcue-logout",
        newValue: "a:123",
      })
    );
  });
  await signIn("b");
  await waitFor(() => expect(caches.get("b")?.draft).not.toBeNull());
  await act(async () => {
    history.pushState(null, "", "#new");
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
  await screen.findByRole("heading", { name: "新餐點草稿" });
  expect(
    screen.queryByRole("button", { name: "重試照片處理" })
  ).not.toBeInTheDocument();
  await act(async () => {
    logoutCleanup.resolve();
  });
});

it("ignores an old account's photo preparation after a new account loads the same meal ID", async () => {
  const sharedId = crypto.randomUUID();
  caches.set("a", { ...emptyCache(), draft: { ...newDraft(), id: sharedId } });
  caches.set("b", { ...emptyCache(), draft: { ...newDraft(), id: sharedId } });
  const decode = deferred<Blob>();
  fixture.preparePhoto.mockReturnValueOnce(decode.promise);
  render(<MealJournal initialProviderMode="live" />);
  await signIn("a");
  fireEvent.click(await screen.findByRole("button", { name: "繼續草稿" }));
  fireEvent.click(screen.getByRole("button", { name: "選擇測試照片" }));
  expect(await screen.findByText("正在準備壓縮照片…")).toBeInTheDocument();
  await signIn("b");
  await screen.findByRole("heading", { name: "新餐點草稿" });
  await act(async () => {
    decode.resolve(new Blob(["a-private-jpeg"], { type: "image/jpeg" }));
  });
  await waitFor(() => expect(caches.get("b")?.draft?.id).toBe(sharedId));
  expect(caches.get("b")?.draft?.photo).toBeUndefined();
  expect(
    fixture.write.mock.calls.some(
      ([uid, value]) => uid === "b" && value.draft?.photo
    )
  ).toBe(false);
  expect(screen.queryByText("正在準備壓縮照片…")).not.toBeInTheDocument();
});

it("never renders, caches, or discards an old account's conflict under the next account", async () => {
  const meal = record("a", "private-a");
  const write = await startConflictRecovery(meal);
  await signIn("b");
  await screen.findByRole("heading", { name: "尚未確認今日記錄" });
  await act(async () => {
    write.resolve();
  });
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "帳戶與安裝" })).toBeEnabled()
  );
  expect(fixture.discard).not.toHaveBeenCalled();
  expect(screen.queryByTestId("editor-meal")).not.toBeInTheDocument();
  expect(
    fixture.write.mock.calls.some(
      ([uid, value]) =>
        uid === "b" && value.draft?.items[0]?.displayName === "private-a"
    )
  ).toBe(false);
  expect(states.get("a")?.jobs).toHaveLength(1);
});

it("rejects a conflict recovery continuation after A to B to A", async () => {
  const meal = record("a", "private-a");
  const write = await startConflictRecovery(meal);
  await signIn("b");
  await screen.findByRole("heading", { name: "尚未確認今日記錄" });
  await signIn("a");
  await screen.findByRole("heading", { name: "private-a" });
  await act(async () => {
    write.resolve();
  });
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "帳戶與安裝" })).toBeEnabled()
  );
  expect(fixture.discard).not.toHaveBeenCalled();
  expect(screen.queryByTestId("editor-meal")).not.toBeInTheDocument();
  expect(states.get("a")?.jobs).toHaveLength(1);
});

it("ignores a delayed B account load when authentication has returned to A", async () => {
  const a = record("a"),
    b = record("b");
  states.set("a", { ...emptySync(), remote: [a] });
  states.set("b", { ...emptySync(), remote: [b] });
  render(<MealJournal initialProviderMode="live" />);
  await signIn("a");
  await screen.findByRole("heading", { name: "meal-a" });
  const loadingB = deferred<LocalMeals>();
  fixture.read.mockImplementation(async (uid: string) =>
    uid === "b" ? loadingB.promise : emptyCache()
  );
  await signIn("b");
  await waitFor(() =>
    expect(fixture.read).toHaveBeenCalledWith("b", "test-tab")
  );
  await signIn("a");
  await act(async () => {
    loadingB.resolve(emptyCache());
  });
  await screen.findByRole("heading", { name: "meal-a" });
  expect(
    screen.queryByRole("heading", { name: "meal-b" })
  ).not.toBeInTheDocument();
});

it("hides the previous account's pending meal names while the next account loads", async () => {
  conflict(record("a", "private-a"));
  render(<MealJournal initialProviderMode="live" />);
  await signIn("a");
  await screen.findByRole("button", { name: "保留修改為新餐點草稿" });
  fireEvent.click(screen.getByRole("button", { name: "帳戶與安裝" }));
  expect(screen.getByText("a@example.com")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "重新登入" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Email" }), {
    target: { value: "private-a@example.com" },
  });

  const loadingB = deferred<LocalMeals>();
  fixture.read.mockImplementation(async (uid: string) =>
    uid === "b" ? loadingB.promise : emptyCache()
  );
  await signIn("b");
  await waitFor(() =>
    expect(fixture.read).toHaveBeenCalledWith("b", "test-tab")
  );
  expect(screen.getByText("正在讀取記錄…")).toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "Email" })).toHaveValue("");
  expect(screen.queryByText(/private-a/)).not.toBeInTheDocument();
  expect(screen.queryByText("a@example.com")).not.toBeInTheDocument();

  await act(async () => {
    loadingB.resolve(emptyCache());
  });
  expect(screen.getByRole("textbox", { name: "Email" })).toHaveValue("");
  fireEvent.click(screen.getByRole("button", { name: "帳戶與安裝" }));
  await screen.findByRole("heading", { name: "尚未確認今日記錄" });
  expect(screen.queryByText(/private-a/)).not.toBeInTheDocument();
});

it("does not restart Email Link completion when authEpoch remounts Account", async () => {
  render(<MealJournal initialProviderMode="live" />);
  await signIn("a");
  fireEvent.click(screen.getByRole("button", { name: "帳戶與安裝" }));
  expect(await screen.findByText("a@example.com")).toBeInTheDocument();

  fixture.emailLink = true;
  localStorage.setItem("kcalcue-login-email", "b@example.com");
  history.replaceState(null, "", "/?mode=signIn&oobCode=email-link-token");
  const completion = deferred<void>();
  fixture.completeEmailLink
    .mockImplementationOnce(async () => {
      await completion.promise;
      fixture.emailLink = false;
      localStorage.removeItem("kcalcue-login-email");
      history.replaceState(null, "", "/#today");
    })
    .mockRejectedValueOnce(new Error("invalid_link"));

  fireEvent.click(screen.getByRole("button", { name: "重新登入" }));
  await waitFor(() =>
    expect(fixture.completeEmailLink).toHaveBeenCalledTimes(1)
  );
  expect(location.search).toContain("oobCode=email-link-token");
  expect(localStorage.getItem("kcalcue-login-email")).toBe("b@example.com");

  const loadingB = deferred<LocalMeals>();
  fixture.read.mockImplementation(async (uid: string) =>
    uid === "b" ? loadingB.promise : emptyCache()
  );
  await signIn("b");
  await waitFor(() =>
    expect(fixture.read).toHaveBeenCalledWith("b", "test-tab")
  );

  const completionCallsAfterAuth = fixture.completeEmailLink.mock.calls.length;
  expect(completionCallsAfterAuth).toBe(1);
  expect(
    screen.queryByText("登入連結無效或已過期，請重新寄送。")
  ).not.toBeInTheDocument();
  expect(screen.queryByText("a@example.com")).not.toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "Email" })).toHaveValue(
    "b@example.com"
  );
  expect(location.search).toContain("oobCode=email-link-token");
  expect(localStorage.getItem("kcalcue-login-email")).toBe("b@example.com");

  await act(async () => {
    loadingB.resolve(emptyCache());
    completion.resolve();
    await completion.promise;
  });
  await waitFor(() =>
    expect(
      screen.getByText("登入成功。草稿需要你確認後才會儲存。")
    ).toBeInTheDocument()
  );
  expect(fixture.completeEmailLink).toHaveBeenCalledTimes(1);
  expect(
    screen.queryByText("登入連結無效或已過期，請重新寄送。")
  ).not.toBeInTheDocument();
  expect(screen.queryByText("a@example.com")).not.toBeInTheDocument();
  expect(localStorage.getItem("kcalcue-login-email")).toBeNull();
  expect(location.search).toBe("");
});

it("does not show A's recoverable draft after its delayed refresh completes under B", async () => {
  const privateDraft = {
    ...newDraft(),
    items: [
      {
        ...createEditableFoodItems(demoFoodAnalysis.foods)[0],
        displayName: "private-a",
      },
    ],
  };
  const summary = {
    tabId: "other-tab",
    revision: crypto.randomUUID(),
    mealId: privateDraft.id,
    label: "private-a",
    date: privateDraft.date,
    updatedAt: Date.now(),
  };
  const delayed = deferred<(typeof summary)[]>();
  let delayA = false;
  fixture.savedDrafts.mockImplementation(async (uid: string) =>
    uid === "a" ? (delayA ? delayed.promise : [summary]) : []
  );
  fixture.restoreDraft.mockResolvedValue(privateDraft);
  render(<MealJournal initialProviderMode="live" />);
  await signIn("a");
  await screen.findByText(/private-a/);
  delayA = true;
  fireEvent.click(screen.getByRole("button", { name: "恢復草稿" }));
  await waitFor(() =>
    expect(fixture.restoreDraft).toHaveBeenCalledWith(
      "a",
      "test-tab",
      "other-tab"
    )
  );
  await signIn("b");
  await waitFor(() =>
    expect(fixture.read).toHaveBeenCalledWith("b", "test-tab")
  );
  fireEvent.click(screen.getByRole("button", { name: "今日" }));
  await screen.findByRole("heading", { name: "尚未確認今日記錄" });
  await act(async () => {
    delayed.resolve([summary]);
  });
  expect(screen.queryByText(/private-a/)).not.toBeInTheDocument();
  expect(
    screen.queryByRole("region", { name: "其他未儲存草稿" })
  ).not.toBeInTheDocument();
});

it("blocks a PWA update when its explicit scoped draft write fails", async () => {
  const meal = {
    ...newDraft(),
    items: [
      {
        ...createEditableFoodItems(demoFoodAnalysis.foods)[0],
        displayName: "unsaved-meal",
      },
    ],
  };
  caches.set("a", { ...emptyCache(), draft: meal });
  render(<MealJournal initialProviderMode="live" />);
  await signIn("a");
  await screen.findByRole("button", { name: "繼續草稿" });
  fixture.write.mockRejectedValueOnce(new Error("IndexedDB quota exceeded"));
  await expect(fixture.beforeUpdate!()).rejects.toThrow(
    "IndexedDB quota exceeded"
  );
  expect(fixture.write).toHaveBeenCalledWith(
    "a",
    expect.objectContaining({ draft: meal }),
    "test-tab"
  );
  await expect(fixture.beforeUpdate!()).resolves.toBeUndefined();
});

it("blocks a PWA update if the account changes during its draft write", async () => {
  caches.set("a", { ...emptyCache(), draft: newDraft() });
  render(<MealJournal initialProviderMode="live" />);
  await signIn("a");
  await screen.findByRole("button", { name: "繼續草稿" });
  const write = deferred<void>();
  fixture.write.mockImplementationOnce(() => write.promise);
  const update = fixture.beforeUpdate!();
  const blocked = expect(update).rejects.toThrow("Draft changed during update");
  await waitFor(() =>
    expect(fixture.write).toHaveBeenCalledWith(
      "a",
      expect.anything(),
      "test-tab"
    )
  );
  await signIn("b");
  await screen.findByRole("heading", { name: "尚未確認今日記錄" });
  await act(async () => {
    write.resolve();
  });
  await blocked;
});

it("blocks a PWA update if the draft changes during its confirmation write", async () => {
  const meal = {
    ...newDraft(),
    items: createEditableFoodItems(demoFoodAnalysis.foods),
  };
  caches.set("a", { ...emptyCache(), draft: meal });
  render(<MealJournal initialProviderMode="live" />);
  await signIn("a");
  fireEvent.click(await screen.findByRole("button", { name: "繼續草稿" }));
  const write = deferred<void>();
  fixture.write.mockImplementationOnce(() => write.promise);
  const update = fixture.beforeUpdate!();
  const blocked = expect(update).rejects.toThrow("Draft changed during update");
  await waitFor(() =>
    expect(fixture.write).toHaveBeenCalledWith(
      "a",
      expect.anything(),
      "test-tab"
    )
  );
  await act(async () => {
    fixture.draftChange!({
      items: [{ ...meal.items[0], displayName: "changed-during-update" }],
      analysis: null,
      analysisProvenance: null,
      mode: "live",
    });
  });
  await act(async () => {
    write.resolve();
  });
  await blocked;
});

it("rejects a pre-delete refresh snapshot and follows up with the current snapshot", async () => {
  const meal = record("a");
  const original = { ...emptySync(), remote: [meal] };
  states.set("a", original);
  const oldRead = deferred<SyncState>(),
    newRead = deferred<SyncState>();
  fixture.state
    .mockResolvedValueOnce(original)
    .mockImplementationOnce(() => oldRead.promise)
    .mockImplementationOnce(() => newRead.promise);
  fixture.remove.mockImplementation(async () => {
    states.set("a", {
      ...original,
      jobs: [
        {
          id: crypto.randomUUID(),
          kind: "delete",
          record: meal,
          expectedVersion: 1,
        },
      ],
    });
  });
  render(<MealJournal initialProviderMode="live" />);
  await signIn("a");
  await screen.findByRole("heading", { name: "meal-a" });
  await waitFor(() => expect(fixture.state).toHaveBeenCalledTimes(2));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "刪除" }));
  });
  const dialog = await screen.findByRole("alertdialog");
  await act(async () => {
    fireEvent.click(within(dialog).getByRole("button", { name: "確認刪除" }));
  });
  expect(
    screen.queryByRole("heading", { name: "meal-a" })
  ).not.toBeInTheDocument();
  await act(async () => {
    oldRead.resolve(original);
  });
  await waitFor(() => expect(fixture.state).toHaveBeenCalledTimes(3));
  expect(
    screen.queryByRole("heading", { name: "meal-a" })
  ).not.toBeInTheDocument();
  await act(async () => {
    newRead.resolve(states.get("a")!);
  });
  expect(
    screen.queryByRole("heading", { name: "meal-a" })
  ).not.toBeInTheDocument();
  expect(screen.getByText(/1 項修改待同步/)).toBeVisible();
});

it("coalesces sync requests arriving during an active refresh into one follow-up", async () => {
  Object.defineProperty(navigator, "onLine", { value: true });
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(Response.json({ ok: true }))
  );
  const first = deferred<void>();
  fixture.sync
    .mockImplementationOnce(() => first.promise)
    .mockImplementation(async () => {
      states.set("a", {
        ...emptySync(),
        remote: [record("a", "new-cloud-meal")],
      });
    });
  render(<MealJournal initialProviderMode="live" />);
  await signIn("a");
  await waitFor(() => expect(fixture.sync).toHaveBeenCalledTimes(1));
  await act(async () => {
    window.dispatchEvent(new Event("kcalcue-sync"));
    window.dispatchEvent(new Event("kcalcue-sync"));
  });
  await act(async () => {
    first.resolve();
  });
  await screen.findByRole("heading", { name: "new-cloud-meal" });
  expect(fixture.sync).toHaveBeenCalledTimes(2);
});

it("does not clear or sign out B when A's logout preflight finishes after an account change", async () => {
  render(<MealJournal initialProviderMode="live" />);
  await signIn("a");
  await screen.findByRole("heading", { name: "尚未確認今日記錄" });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "帳戶與安裝" }));
  });
  const preflight = deferred<SyncState>();
  fixture.state.mockImplementationOnce(() => preflight.promise);
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "登出並清除本機資料" }));
  });
  await signIn("b");
  await screen.findByText("b@example.com");
  await act(async () => {
    preflight.resolve(emptySync());
  });
  expect(fixture.clear).not.toHaveBeenCalled();
  expect(fixture.clearSync).not.toHaveBeenCalled();
  expect(fixture.signOut).not.toHaveBeenCalled();
  expect(screen.getByText("b@example.com")).toBeVisible();
  expect(localStorage.getItem("kcalcue-logout")).toBeNull();
});

it("clears an obsolete trial access error after a later successful sync", async () => {
  Object.defineProperty(navigator, "onLine", { value: true });
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(Response.json({ ok: true }))
  );
  fixture.sync.mockRejectedValueOnce(
    new RepositoryError("trial_access_required", 403)
  );
  render(<MealJournal initialProviderMode="live" />);
  await signIn("a");
  await screen.findByText(/這個 Email 尚未獲得試用權限/);
  await act(async () => {
    window.dispatchEvent(new Event("kcalcue-sync"));
  });
  await waitFor(() => expect(fixture.sync).toHaveBeenCalledTimes(2));
  await waitFor(() =>
    expect(
      screen.queryByText(/這個 Email 尚未獲得試用權限/)
    ).not.toBeInTheDocument()
  );
});

it("clears server metadata when preserving a conflicted edit as a new meal", async () => {
  const meal = {
    ...record("a"),
    mode: "live" as const,
    analysis: demoFoodAnalysis,
    analysisProvenance: provenance,
    schemaVersion: 1,
    createdAt: "2026-08-01T00:00:00.000Z",
  };
  const write = await startConflictRecovery(meal);
  const copy = fixture.write.mock.calls.find(
    ([, value]) =>
      value.draft?.items[0]?.displayName === meal.items[0].displayName
  )![1].draft;
  expect(copy.id).not.toBe(meal.id);
  expect(copy.version).toBe(0);
  expect(copy.createdAt).toBeUndefined();
  expect(copy.schemaVersion).toBeUndefined();
  expect(copy.pendingMutation).toBeUndefined();
  expect(copy.items).toEqual(meal.items);
  expect(copy.analysis).toEqual(meal.analysis);
  expect(copy.analysisProvenance).toEqual(provenance);
  expect(meal.createdAt).toBe("2026-08-01T00:00:00.000Z");
  await act(async () => {
    write.resolve();
  });
  await screen.findByTestId("editor-meal");
  expect(screen.getByTestId("editor-meal")).toHaveAttribute(
    "data-created-at",
    "unknown"
  );
});

it("retains server creation metadata when opening an ordinary edit", async () => {
  const meal = {
    ...record("a"),
    schemaVersion: 1,
    createdAt: "2026-08-01T00:00:00.000Z",
  };
  states.set("a", { ...emptySync(), remote: [meal] });
  render(<MealJournal initialProviderMode="live" />);
  await signIn("a");
  await screen.findByRole("heading", { name: "meal-a" });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "查看／修正" }));
  });
  await screen.findByTestId("editor-meal");
  expect(screen.getByTestId("editor-meal")).toHaveAttribute(
    "data-created-at",
    meal.createdAt
  );
});

it("reuses a saved retry identity when only server metadata was added to the restored draft", async () => {
  const meal = { ...record("a"), analysisProvenance: undefined };
  caches.set("a", { ...emptyCache(), draft: meal });
  fixture.save.mockRejectedValue(new Error("Local storage unavailable"));
  render(<MealJournal initialProviderMode="live" />);
  await signIn("a");
  await act(async () => {
    fireEvent.click(await screen.findByRole("button", { name: "繼續草稿" }));
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "離線儲存餐點" }));
  });
  await waitFor(() => expect(fixture.save).toHaveBeenCalledTimes(1));
  await waitFor(() =>
    expect(caches.get("a")?.draft?.pendingMutation).toBeDefined()
  );
  const retained = structuredClone(caches.get("a")!);
  retained.draft = {
    ...retained.draft!,
    schemaVersion: 1,
    createdAt: "2026-08-01T00:00:00.000Z",
    analysisProvenance: null,
  };
  cleanup();
  caches.set("a", retained);
  render(<MealJournal initialProviderMode="live" />);
  await signIn("a");
  // The failed save left #new selected, so reload restores the editor directly.
  await screen.findByTestId("editor-meal");
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "離線儲存餐點" }));
  });
  await waitFor(() => expect(fixture.save).toHaveBeenCalledTimes(2));
  expect(fixture.save.mock.calls[1][1]).toBe(fixture.save.mock.calls[0][1]);
  expect(fixture.save.mock.calls[1][0].createdAt).toBe(
    "2026-08-01T00:00:00.000Z"
  );
});

it("replaces an unsaved analysis baseline only when a new analysis arrives", async () => {
  const items = createEditableFoodItems(demoFoodAnalysis.foods);
  const draft = {
    ...newDraft(),
    mode: "live" as const,
    analysis: demoFoodAnalysis,
    analysisProvenance: provenance,
    items,
    originalItems: items,
    calorieCorrection: { kcal: 650, source: "user" as const },
    calorieInput: "650",
  };
  caches.set("a", { ...emptyCache(), draft });
  render(<MealJournal initialProviderMode="live" />);
  await signIn("a");
  await act(async () => {
    fireEvent.click(await screen.findByRole("button", { name: "繼續草稿" }));
  });
  await screen.findByTestId("editor-meal");
  // Metadata alone is not a food change and must not erase manual kcal input.
  const metadataOnly = { ...provenance, reportedModel: null };
  await act(async () => {
    fixture.draftChange!({
      items,
      analysis: demoFoodAnalysis,
      analysisProvenance: metadataOnly,
      mode: "live",
    });
  });
  await waitFor(() =>
    expect(caches.get("a")?.draft?.analysisProvenance).toEqual(metadataOnly)
  );
  expect(caches.get("a")?.draft?.calorieInput).toBe("650");
  expect(caches.get("a")?.draft?.calorieCorrection).toEqual(
    draft.calorieCorrection
  );

  const nextAnalysis = {
    ...demoFoodAnalysis,
    foods: [demoFoodAnalysis.foods[1]],
  };
  const nextItems = createEditableFoodItems(nextAnalysis.foods);
  const nextProvenance = {
    ...provenance,
    analyzedAt: "2026-09-26T12:00:00.000Z",
  };
  await act(async () => {
    fixture.draftChange!({
      items: nextItems,
      analysis: nextAnalysis,
      analysisProvenance: nextProvenance,
      mode: "live",
    });
  });
  await waitFor(() =>
    expect(caches.get("a")?.draft?.analysisProvenance).toEqual(nextProvenance)
  );
  expect(caches.get("a")?.draft?.originalItems).toEqual(nextItems);
  expect(caches.get("a")?.draft?.calorieCorrection).toBeNull();
  await act(async () => {
    fixture.draftChange!({
      items: nextItems.map((item) => ({
        ...item,
        portionMin: item.portionMin! + 1,
      })),
      analysis: nextAnalysis,
      analysisProvenance: nextProvenance,
      mode: "live",
    });
  });
  await waitFor(() =>
    expect(caches.get("a")?.draft?.items[0].portionMin).toBe(
      nextItems[0].portionMin! + 1
    )
  );
  expect(caches.get("a")?.draft?.originalItems).toEqual(nextItems);
  expect(caches.get("a")?.draft?.analysisProvenance).toEqual(nextProvenance);
});

it("retains a saved meal draft when only originalPortionMin/Max preset baseline changes", async () => {
  const baseItem = createEditableFoodItems([demoFoodAnalysis.foods[0]])[0];
  const savedItem = {
    ...baseItem,
    portionMin: 125,
    portionMax: 225,
    originalPortionMin: 100,
    originalPortionMax: 150,
  };
  const meal: MealRecord = {
    ...record("a", "白飯"),
    items: [savedItem],
    originalItems: [baseItem],
  };
  states.set("a", { ...emptySync(), remote: [meal] });

  render(<MealJournal initialProviderMode="live" />);
  await signIn("a");
  await screen.findByRole("heading", { name: "白飯" });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "查看／修正" }));
  });
  await screen.findByTestId("editor-meal");
  expect(caches.get("a")?.draft ?? null).toBeNull();

  // Manual portion edit that returns to 125–225 but moves the preset baseline to 125–225.
  await act(async () => {
    fixture.draftChange!({
      items: [
        { ...savedItem, originalPortionMin: 125, originalPortionMax: 225 },
      ],
      analysis: null,
      analysisProvenance: null,
      mode: meal.mode,
    });
  });

  await waitFor(() =>
    expect(caches.get("a")?.draft?.items[0]?.originalPortionMin).toBe(125)
  );
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "今日" }));
  });
  expect(screen.getByText("有一份未儲存草稿")).toBeVisible();
});

it("acknowledges a blocked-save retry and clears the draft when only unitPortionMemory changed", async () => {
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    value: true,
  });
  const item = createEditableFoodItems([demoFoodAnalysis.foods[0]])[0];
  const draft: MealDraft = {
    ...newDraft(),
    mode: "live",
    analysis: demoFoodAnalysis,
    analysisProvenance: provenance,
    items: [item],
    originalItems: [item],
  };
  caches.set("a", { ...emptyCache(), draft });
  fixture.save.mockImplementation(
    async (command: MealDraft, mutationId: string, uid: string) => {
      const queuedRecord: MealRecord = {
        ...command,
        userId: uid,
        version: 0,
        mutationId,
        updatedAt: "2026-10-08T00:00:00.000Z",
      };
      states.set(uid, {
        remote: [],
        syncedAt: null,
        jobs: [
          {
            id: mutationId,
            kind: "save",
            record: queuedRecord,
            expectedVersion: 0,
            error: "storage_quota",
          },
        ],
      });
    }
  );

  render(<MealJournal initialProviderMode="live" />);
  await signIn("a");
  await act(async () => {
    fireEvent.click(await screen.findByRole("button", { name: "繼續草稿" }));
  });
  await screen.findByTestId("editor-meal");
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "儲存餐點" }));
  });
  await waitFor(() => expect(fixture.save).toHaveBeenCalledTimes(1));
  await waitFor(() =>
    expect(caches.get("a")?.draft?.pendingMutation).toBeDefined()
  );
  expect(fixture.save.mock.calls[0][0].unitPortionMemory).toBeUndefined();

  // Simulate toggling an unconvertible unit and returning to the same persisted items.
  const unitPortionMemory: NonNullable<MealDraft["unitPortionMemory"]> = {
    [item.id]: {
      byUnit: {
        [item.unit]: {
          unit: item.unit,
          portionMin: item.portionMin!,
          portionMax: item.portionMax!,
          originalPortionMin: item.originalPortionMin!,
          originalPortionMax: item.originalPortionMax!,
        },
      },
    },
  };
  await act(async () => {
    fixture.draftChange!({
      items: [item],
      analysis: demoFoodAnalysis,
      analysisProvenance: provenance,
      mode: "live",
      unitPortionMemory,
    });
  });
  await waitFor(() =>
    expect(caches.get("a")?.draft?.unitPortionMemory).toEqual(unitPortionMemory)
  );

  const committed: MealRecord = {
    ...fixture.save.mock.calls[0][0],
    userId: "a",
    version: 1,
    mutationId: fixture.save.mock.calls[0][1],
    updatedAt: "2026-10-08T00:01:00.000Z",
  };
  states.set("a", {
    remote: [committed],
    jobs: [],
    syncedAt: "2026-10-08T00:01:00.000Z",
  });
  await act(async () => {
    window.dispatchEvent(new Event("kcalcue-sync"));
  });

  await screen.findByRole("heading", { name: item.displayName });
  await waitFor(() => expect(caches.get("a")?.draft ?? null).toBeNull());
  expect(screen.queryByTestId("editor-meal")).not.toBeInTheDocument();
});

it("reuses pendingMutation identity when only unitPortionMemory changes on the active draft", async () => {
  const item = createEditableFoodItems([demoFoodAnalysis.foods[0]])[0];
  const draft: MealDraft = {
    ...newDraft(),
    mode: "live",
    analysis: demoFoodAnalysis,
    analysisProvenance: provenance,
    items: [item],
    originalItems: [item],
  };
  caches.set("a", { ...emptyCache(), draft });
  fixture.save.mockRejectedValue(new Error("Local storage unavailable"));

  render(<MealJournal initialProviderMode="live" />);
  await signIn("a");
  await act(async () => {
    fireEvent.click(await screen.findByRole("button", { name: "繼續草稿" }));
  });
  await screen.findByTestId("editor-meal");
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "離線儲存餐點" }));
  });
  await waitFor(() => expect(fixture.save).toHaveBeenCalledTimes(1));
  await waitFor(() =>
    expect(caches.get("a")?.draft?.pendingMutation).toBeDefined()
  );
  const firstMutationId = fixture.save.mock.calls[0][1];

  const unitPortionMemory: NonNullable<MealDraft["unitPortionMemory"]> = {
    [item.id]: {
      byUnit: {
        [item.unit]: {
          unit: item.unit,
          portionMin: item.portionMin!,
          portionMax: item.portionMax!,
          originalPortionMin: item.originalPortionMin!,
          originalPortionMax: item.originalPortionMax!,
        },
      },
    },
  };
  await act(async () => {
    fixture.draftChange!({
      items: [item],
      analysis: demoFoodAnalysis,
      analysisProvenance: provenance,
      mode: "live",
      unitPortionMemory,
    });
  });
  await waitFor(() =>
    expect(caches.get("a")?.draft?.unitPortionMemory).toEqual(unitPortionMemory)
  );
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "離線儲存餐點" }));
  });
  await waitFor(() => expect(fixture.save).toHaveBeenCalledTimes(2));
  expect(fixture.save.mock.calls[1][1]).toBe(firstMutationId);
  expect(fixture.save.mock.calls[1][0].unitPortionMemory).toBeUndefined();

  // Clearing unitPortionMemory to an empty object or undefined still preserves retry identity.
  await act(async () => {
    fixture.draftChange!({
      items: [item],
      analysis: demoFoodAnalysis,
      analysisProvenance: provenance,
      mode: "live",
      unitPortionMemory: {},
    });
  });
  await waitFor(() =>
    expect(caches.get("a")?.draft?.unitPortionMemory).toEqual({})
  );
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "離線儲存餐點" }));
  });
  await waitFor(() => expect(fixture.save).toHaveBeenCalledTimes(3));
  expect(fixture.save.mock.calls[2][1]).toBe(firstMutationId);
  expect(fixture.save.mock.calls[2][0].unitPortionMemory).toBeUndefined();
});

// Exact v0.1.3 (pre-PR #151) commandFingerprint serialization that retained unitPortionMemory.
function legacyPre151CommandFingerprint(draft: MealDraft) {
  const next = {
    ...draft,
    photoPath: null,
    photo: undefined,
    calorieInput: undefined,
    savePhoto: Boolean(draft.savePhoto),
    removePhoto: Boolean(draft.removePhoto),
    photoSignature: draft.photo
      ? `${draft.photo.size}:${draft.photo.type}`
      : null,
  };
  return JSON.stringify({
    ...next,
    analysisProvenance: next.analysisProvenance ?? undefined,
    schemaVersion: undefined,
    createdAt: undefined,
    calorieInput: undefined,
    originalEnrichmentContext: undefined,
    photo: undefined,
    pendingMutation: undefined,
  });
}

function unitMemoryFor(
  item: MealDraft["items"][number]
): NonNullable<MealDraft["unitPortionMemory"]> {
  return {
    [item.id]: {
      byUnit: {
        [item.unit]: {
          unit: item.unit,
          portionMin: item.portionMin!,
          portionMax: item.portionMax!,
          originalPortionMin: item.originalPortionMin!,
          originalPortionMax: item.originalPortionMax!,
        },
      },
    },
  };
}

it("acknowledges a committed legacy pendingMutation whose stored fingerprint includes unitPortionMemory", async () => {
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    value: true,
  });
  const item = createEditableFoodItems([demoFoodAnalysis.foods[0]])[0];
  const unitPortionMemory = unitMemoryFor(item);
  const legacyMutationId = crypto.randomUUID();
  const persistedBase: MealDraft = {
    ...newDraft(),
    mode: "live",
    analysis: demoFoodAnalysis,
    analysisProvenance: provenance,
    items: [item],
    originalItems: [item],
  };
  const baseDraft: MealDraft = {
    ...persistedBase,
    unitPortionMemory,
  };
  const legacyFingerprint = legacyPre151CommandFingerprint(baseDraft);
  expect(legacyFingerprint).toContain('"unitPortionMemory"');
  const draft: MealDraft = {
    ...baseDraft,
    pendingMutation: { id: legacyMutationId, fingerprint: legacyFingerprint },
  };
  const persistedRecord: MealRecord = {
    ...persistedBase,
    userId: "a",
    version: 0,
    mutationId: legacyMutationId,
    updatedAt: "2026-10-08T00:00:00.000Z",
  };
  caches.set("a", { ...emptyCache(), draft });
  states.set("a", {
    remote: [],
    syncedAt: null,
    jobs: [
      {
        id: legacyMutationId,
        kind: "save",
        record: persistedRecord,
        expectedVersion: 0,
        error: "storage_quota",
      },
    ],
  });

  render(<MealJournal initialProviderMode="live" />);
  await signIn("a");
  await act(async () => {
    fireEvent.click(await screen.findByRole("button", { name: "繼續草稿" }));
  });
  await screen.findByTestId("editor-meal");

  const committed: MealRecord = {
    ...persistedRecord,
    version: 1,
    updatedAt: "2026-10-08T00:01:00.000Z",
  };
  states.set("a", {
    remote: [committed],
    jobs: [],
    syncedAt: "2026-10-08T00:01:00.000Z",
  });
  await act(async () => {
    window.dispatchEvent(new Event("kcalcue-sync"));
  });

  await screen.findByRole("heading", { name: item.displayName });
  await waitFor(() => expect(caches.get("a")?.draft ?? null).toBeNull());
  expect(screen.queryByTestId("editor-meal")).not.toBeInTheDocument();
});

it("reuses the original mutation ID on retry for a legacy pendingMutation fingerprint containing unitPortionMemory", async () => {
  const item = createEditableFoodItems([demoFoodAnalysis.foods[0]])[0];
  const unitPortionMemory = unitMemoryFor(item);
  const legacyMutationId = crypto.randomUUID();
  const baseDraft: MealDraft = {
    ...newDraft(),
    mode: "live",
    analysis: demoFoodAnalysis,
    analysisProvenance: provenance,
    items: [item],
    originalItems: [item],
    unitPortionMemory,
  };
  const legacyFingerprint = legacyPre151CommandFingerprint(baseDraft);
  expect(legacyFingerprint).toContain('"unitPortionMemory"');
  const draft: MealDraft = {
    ...baseDraft,
    pendingMutation: { id: legacyMutationId, fingerprint: legacyFingerprint },
  };
  caches.set("a", { ...emptyCache(), draft });
  fixture.save.mockRejectedValue(new Error("Local storage unavailable"));

  render(<MealJournal initialProviderMode="live" />);
  await signIn("a");
  await act(async () => {
    fireEvent.click(await screen.findByRole("button", { name: "繼續草稿" }));
  });
  await screen.findByTestId("editor-meal");
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "離線儲存餐點" }));
  });

  await waitFor(() => expect(fixture.save).toHaveBeenCalledTimes(1));
  expect(fixture.save.mock.calls[0][1]).toBe(legacyMutationId);
  expect(fixture.save.mock.calls[0][0].unitPortionMemory).toBeUndefined();
});

it("does not clear the draft or reuse mutation ID when actual meal content differs from a legacy fingerprint", async () => {
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    value: true,
  });
  const item = createEditableFoodItems([demoFoodAnalysis.foods[0]])[0];
  const unitPortionMemory = unitMemoryFor(item);
  const legacyMutationId = crypto.randomUUID();
  const persistedBase: MealDraft = {
    ...newDraft(),
    mode: "live",
    analysis: demoFoodAnalysis,
    analysisProvenance: provenance,
    items: [item],
    originalItems: [item],
  };
  const originalDraft: MealDraft = {
    ...persistedBase,
    unitPortionMemory,
  };
  const legacyFingerprint = legacyPre151CommandFingerprint(originalDraft);
  const editedItem = {
    ...item,
    portionMin: item.portionMin! + 50,
    portionMax: item.portionMax! + 50,
  };
  const editedDraft: MealDraft = {
    ...originalDraft,
    items: [editedItem],
    pendingMutation: { id: legacyMutationId, fingerprint: legacyFingerprint },
  };
  const committed: MealRecord = {
    ...persistedBase,
    userId: "a",
    version: 1,
    mutationId: legacyMutationId,
    updatedAt: "2026-10-08T00:01:00.000Z",
  };
  caches.set("a", { ...emptyCache(), draft: editedDraft });
  states.set("a", { remote: [], syncedAt: null, jobs: [] });
  fixture.save.mockRejectedValue(new Error("Local storage unavailable"));

  render(<MealJournal initialProviderMode="live" />);
  await signIn("a");
  await act(async () => {
    fireEvent.click(await screen.findByRole("button", { name: "繼續草稿" }));
  });
  await screen.findByTestId("editor-meal");

  states.set("a", {
    remote: [committed],
    jobs: [],
    syncedAt: "2026-10-08T00:01:00.000Z",
  });
  await act(async () => {
    window.dispatchEvent(new Event("kcalcue-sync"));
  });
  await waitFor(() => expect(fixture.sync).toHaveBeenCalledTimes(2));
  expect(screen.getByTestId("editor-meal")).toBeInTheDocument();
  expect(caches.get("a")?.draft?.items[0]?.portionMin).toBe(
    editedItem.portionMin
  );

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "儲存餐點" }));
  });
  await waitFor(() => expect(fixture.save).toHaveBeenCalledTimes(1));
  expect(fixture.save.mock.calls[0][1]).not.toBe(legacyMutationId);
});

it("does not acknowledge or reuse mutation ID when a stored legacy fingerprint is malformed", async () => {
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    value: true,
  });
  const item = createEditableFoodItems([demoFoodAnalysis.foods[0]])[0];
  const legacyMutationId = crypto.randomUUID();
  const persistedBase: MealDraft = {
    ...newDraft(),
    mode: "live",
    analysis: demoFoodAnalysis,
    analysisProvenance: provenance,
    items: [item],
    originalItems: [item],
  };
  const draft: MealDraft = {
    ...persistedBase,
    unitPortionMemory: unitMemoryFor(item),
    pendingMutation: { id: legacyMutationId, fingerprint: "{not-valid-json" },
  };
  const committed: MealRecord = {
    ...persistedBase,
    userId: "a",
    version: 1,
    mutationId: legacyMutationId,
    updatedAt: "2026-10-08T00:01:00.000Z",
  };
  caches.set("a", { ...emptyCache(), draft });
  states.set("a", { remote: [], syncedAt: null, jobs: [] });
  fixture.save.mockRejectedValue(new Error("Local storage unavailable"));

  render(<MealJournal initialProviderMode="live" />);
  await signIn("a");
  await act(async () => {
    fireEvent.click(await screen.findByRole("button", { name: "繼續草稿" }));
  });
  await screen.findByTestId("editor-meal");

  states.set("a", {
    remote: [committed],
    jobs: [],
    syncedAt: "2026-10-08T00:01:00.000Z",
  });
  await act(async () => {
    window.dispatchEvent(new Event("kcalcue-sync"));
  });
  await waitFor(() => expect(fixture.sync).toHaveBeenCalledTimes(2));
  expect(screen.getByTestId("editor-meal")).toBeInTheDocument();
  expect(caches.get("a")?.draft?.id).toBe(draft.id);

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "儲存餐點" }));
  });
  await waitFor(() => expect(fixture.save).toHaveBeenCalledTimes(1));
  expect(fixture.save.mock.calls[0][1]).not.toBe(legacyMutationId);
});
