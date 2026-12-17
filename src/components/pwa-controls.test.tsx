// @vitest-environment jsdom
import { useRef } from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PwaControls, type PwaControlsState } from "./pwa-controls";

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: false }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function offerUpdate(postMessage: ReturnType<typeof vi.fn>) {
  window.dispatchEvent(
    new CustomEvent("kcalcue-update", {
      detail: { state: "installed", postMessage } as unknown as ServiceWorker,
    })
  );
}

it("does not activate a waiting service worker when draft durability fails", async () => {
  const postMessage = vi.fn();
  const beforeUpdate = vi
    .fn()
    .mockRejectedValue(new Error("IndexedDB unavailable"));
  render(<PwaControls visible={false} beforeUpdate={beforeUpdate} />);
  offerUpdate(postMessage);
  fireEvent.click(
    await screen.findByRole("button", { name: "保存草稿並更新" })
  );
  expect(
    await screen.findByText("草稿未能保存，請先儲存或放棄修改後再更新。")
  ).toBeVisible();
  expect(beforeUpdate).toHaveBeenCalledTimes(1);
  expect(postMessage).not.toHaveBeenCalled();
});

it("activates a waiting service worker only after draft durability succeeds", async () => {
  const postMessage = vi.fn();
  const beforeUpdate = vi.fn().mockResolvedValue(undefined);
  render(<PwaControls visible={false} beforeUpdate={beforeUpdate} />);
  offerUpdate(postMessage);
  fireEvent.click(
    await screen.findByRole("button", { name: "保存草稿並更新" })
  );
  await waitFor(() =>
    expect(postMessage).toHaveBeenCalledWith({ type: "ACTIVATE_UPDATE" })
  );
  expect(beforeUpdate).toHaveBeenCalledTimes(1);
  expect(screen.getByText("草稿已保留，正在更新…")).toBeVisible();
});

it("wraps visible content in a named complementary landmark when asLandmark is true while keeping live regions mounted when empty", async () => {
  const beforeUpdate = vi.fn().mockResolvedValue(undefined);
  render(
    <PwaControls visible={false} asLandmark beforeUpdate={beforeUpdate} />
  );

  // No landmark or visual notice chrome while empty, but polite live regions stay mounted
  expect(
    screen.queryByRole("complementary", { name: "應用程式安裝與更新" })
  ).not.toBeInTheDocument();
  expect(document.querySelector(".journal-notice")).not.toBeInTheDocument();
  const initialLiveRegions = screen.getAllByRole("status");
  expect(initialLiveRegions).toHaveLength(2);
  for (const region of initialLiveRegions) {
    expect(region).toHaveAttribute("aria-live", "polite");
    expect(region).toHaveAttribute("aria-atomic", "true");
    expect(region).toHaveClass("sr-only");
    expect(region).toHaveTextContent("");
  }

  const postMessage = vi.fn();
  offerUpdate(postMessage);
  const landmark = await screen.findByRole("complementary", {
    name: "應用程式安裝與更新",
  });
  expect(landmark).toContainElement(
    screen.getByRole("button", { name: "保存草稿並更新" })
  );
  // Persistent live region updated in place without remounting
  expect(screen.getAllByRole("status")[0]).toBe(initialLiveRegions[0]);
  expect(initialLiveRegions[0]).not.toHaveClass("sr-only");
  expect(initialLiveRegions[0]).toHaveTextContent("有新版本可用");

  fireEvent.click(screen.getByRole("button", { name: "保存草稿並更新" }));
  await waitFor(() =>
    expect(initialLiveRegions[1]).toHaveTextContent("草稿已保留，正在更新…")
  );
  expect(screen.getAllByRole("status")[1]).toBe(initialLiveRegions[1]);
  expect(initialLiveRegions[1]).not.toHaveClass("sr-only");
});

it("preserves install prompt, waiting update, and draft protection when mount position changes", async () => {
  const prompt = vi.fn().mockResolvedValue(undefined);
  const postMessage = vi.fn();
  const beforeUpdate = vi
    .fn()
    .mockRejectedValueOnce(new Error("Draft dirty"))
    .mockResolvedValueOnce(undefined);

  function Harness({ account }: { account: boolean }) {
    const stateRef = useRef<PwaControlsState | null>(null);
    return account ? (
      <main id="main-content">
        <PwaControls visible beforeUpdate={beforeUpdate} stateRef={stateRef} />
      </main>
    ) : (
      <div>
        <PwaControls
          visible={false}
          asLandmark
          beforeUpdate={beforeUpdate}
          stateRef={stateRef}
        />
      </div>
    );
  }

  const { rerender } = render(<Harness account={false} />);

  const installEvent = Object.assign(
    new Event("beforeinstallprompt", { cancelable: true }),
    {
      prompt,
      userChoice: Promise.resolve({ outcome: "accepted" }),
    }
  );
  window.dispatchEvent(installEvent);
  offerUpdate(postMessage);

  expect(
    await screen.findByRole("button", { name: "加入主畫面" })
  ).toBeVisible();
  expect(
    await screen.findByRole("button", { name: "保存草稿並更新" })
  ).toBeVisible();

  // Move PwaControls into <main> (account view)
  rerender(<Harness account={true} />);

  const installBtn = await screen.findByRole("button", { name: "加入主畫面" });
  expect(installBtn).toBeVisible();
  fireEvent.click(installBtn);
  await waitFor(() => expect(prompt).toHaveBeenCalledTimes(1));

  // Draft durability failure blocks activation
  fireEvent.click(screen.getByRole("button", { name: "保存草稿並更新" }));
  expect(
    await screen.findByText("草稿未能保存，請先儲存或放棄修改後再更新。")
  ).toBeVisible();
  expect(postMessage).not.toHaveBeenCalled();

  // Move PwaControls back outside <main> and verify error message + update button persist
  rerender(<Harness account={false} />);
  expect(
    await screen.findByText("草稿未能保存，請先儲存或放棄修改後再更新。")
  ).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "保存草稿並更新" }));
  await waitFor(() =>
    expect(postMessage).toHaveBeenCalledWith({ type: "ACTIVATE_UPDATE" })
  );
  expect(screen.getByText("草稿已保留，正在更新…")).toBeVisible();
});
