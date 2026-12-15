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

it("wraps content in a named complementary landmark when asLandmark is true and renders nothing when empty", async () => {
  const beforeUpdate = vi.fn().mockResolvedValue(undefined);
  const { container } = render(
    <PwaControls visible={false} asLandmark beforeUpdate={beforeUpdate} />
  );
  expect(container).toBeEmptyDOMElement();

  offerUpdate(vi.fn());
  const landmark = await screen.findByRole("complementary", {
    name: "應用程式安裝與更新",
  });
  expect(landmark).toContainElement(
    screen.getByRole("button", { name: "保存草稿並更新" })
  );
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
