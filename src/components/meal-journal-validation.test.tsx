// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createEditableFoodItems } from "@/lib/domain/editable-meal";
import { demoFoodAnalysis } from "@/lib/providers/food-vision/demo";
import { newDraft, type MealRecord } from "@/lib/meals/types";

const fixture = vi.hoisted(() => ({
  callback: null as null | ((user: { uid: string; email: string }) => void),
  save: vi.fn(),
  cachedDraft: null as MealRecord | null,
}));

vi.mock("@/lib/firebase/client", () => ({
  cloudConfigured: () => true,
  hasEmailLink: () => false,
  signOut: vi.fn(),
  firebaseAuth: () => ({ currentUser: { uid: "val-user" } }),
  onAuthStateChanged: (_auth: unknown, callback: typeof fixture.callback) => {
    fixture.callback = callback;
    return () => {};
  },
}));

vi.mock("@/lib/meals/repository", () => ({
  RepositoryError: class extends Error {},
  MealRepository: class {
    list = async () => [];
    state = async () => ({ remote: [], jobs: [], syncedAt: null });
    sync = async () => {};
    delete = async () => {};
    save = fixture.save;
  },
}));

vi.mock("@/lib/meals/cache", () => ({
  draftTabId: () => "val-tab",
  prepareDraftTabId: async () => "val-tab",
  localMeals: {
    read: async () => ({
      records: [],
      draft: fixture.cachedDraft,
      syncedAt: null,
    }),
    write: async () => {},
    writeSnapshot: async () => {},
    clear: async () => {},
    listDrafts: async () => [],
    restoreDraft: vi.fn(),
  },
}));

vi.mock("./pwa-controls", () => ({ PwaControls: () => null }));
vi.mock("./firebase-account", () => ({ Account: () => null }));

import { MealJournal } from "./meal-journal";

beforeEach(() => {
  fixture.save.mockReset().mockResolvedValue(undefined);
  fixture.cachedDraft = {
    ...newDraft(),
    mode: "manual",
    date: "2026-10-07",
    time: "12:30",
    userId: "val-user",
    updatedAt: "2026-10-07T00:00:00.000Z",
    mutationId: crypto.randomUUID(),
    items: [createEditableFoodItems(demoFoodAnalysis.foods)[0]!],
  } as MealRecord;
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    value: false,
  });
});

afterEach(() => {
  cleanup();
});

it("propagates validationAttempt from MealJournal.save() into FoodEditor for unblurred invalid portions and blank food names without reportValidity()", async () => {
  render(<MealJournal initialProviderMode="live" />);
  await act(async () => {
    fixture.callback!({ uid: "val-user", email: "val@example.com" });
  });
  fireEvent.click(await screen.findByRole("button", { name: "繼續草稿" }));

  const minInput = screen.getByLabelText("最少份量") as HTMLInputElement;
  const minErrorId = `${minInput.id}-error`;
  const minReportValidity = vi.spyOn(minInput, "reportValidity");

  // Type out-of-range portion without blurring, then click Save
  fireEvent.change(minInput, { target: { value: "9999" } });
  expect(minInput).not.toHaveAttribute("aria-invalid");

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "離線儲存餐點" }));
  });

  expect(minReportValidity).not.toHaveBeenCalled();
  expect(minInput).toHaveFocus();
  expect(minInput).toHaveAttribute("aria-invalid", "true");
  expect(minInput).toHaveAttribute("aria-describedby", minErrorId);
  expect(document.getElementById(minErrorId)).toHaveTextContent(
    "請輸入 0.1 至 5000 的份量。"
  );
  expect(fixture.save).not.toHaveBeenCalled();

  // Fix portion, then clear food name without blurring, then click Save
  fireEvent.change(minInput, { target: { value: "180" } });
  fireEvent.blur(minInput);
  expect(minInput).not.toHaveAttribute("aria-invalid");

  const nameInput = screen.getByLabelText("食物名稱") as HTMLInputElement;
  const nameErrorId = `${nameInput.id}-error`;
  const nameReportValidity = vi.spyOn(nameInput, "reportValidity");

  fireEvent.change(nameInput, { target: { value: "" } });
  expect(nameInput).not.toHaveAttribute("aria-invalid");

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "離線儲存餐點" }));
  });

  expect(nameReportValidity).not.toHaveBeenCalled();
  expect(nameInput).toHaveFocus();
  expect(nameInput).toHaveAttribute("aria-invalid", "true");
  expect(nameInput).toHaveAttribute("aria-describedby", nameErrorId);
  expect(document.getElementById(nameErrorId)).toHaveTextContent(
    "請輸入食物名稱。"
  );
  expect(fixture.save).not.toHaveBeenCalled();
});
