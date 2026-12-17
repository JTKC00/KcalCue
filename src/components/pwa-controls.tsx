"use client";
import { useEffect, useState, type MutableRefObject } from "react";
import { LiveRegion } from "./live-region";

interface InstallEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: string }>;
}

export interface PwaControlsState {
  install: InstallEvent | null;
  installed: boolean;
  waiting: ServiceWorker | null;
  message: string;
  onSync?: (() => void) | null;
}

export function PwaControls({
  visible,
  asLandmark = false,
  beforeUpdate,
  stateRef,
}: {
  visible: boolean;
  asLandmark?: boolean;
  beforeUpdate: () => Promise<void>;
  stateRef?: MutableRefObject<PwaControlsState | null>;
}) {
  const [install, setInstall] = useState<InstallEvent | null>(null);
  const [installed, setInstalled] = useState(false);
  const [ios, setIos] = useState(false);
  const [waiting, setWaiting] = useState<ServiceWorker | null>(null);
  const [message, setMessage] = useState("");
  const [dismissed, setDismissed] = useState(false);
  useEffect(() => {
    const store = stateRef
      ? (stateRef.current ??= {
          install: null,
          installed: false,
          waiting: null,
          message: "",
        })
      : null;
    const standalone =
      matchMedia("(display-mode: standalone)").matches ||
      Boolean((navigator as Navigator & { standalone?: boolean }).standalone);
    const syncFromStore = () => {
      if (!store) return;
      setInstall(store.install);
      setInstalled(store.installed || standalone);
      setWaiting(store.waiting);
      setMessage(store.message);
    };
    // These values come from browser-only installation state after hydration.
    setInstalled(Boolean(store?.installed) || standalone);
    setIos(
      /iPad|iPhone|iPod/.test(navigator.userAgent) ||
        (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
    );
    setDismissed(localStorage.getItem("kcalcue-install-dismissed") === "yes");
    if (store) {
      store.onSync = syncFromStore;
      if (store.install) setInstall(store.install);
      if (store.waiting) setWaiting(store.waiting);
      if (store.message) setMessage(store.message);
    }
    const prompt = (event: Event) => {
      event.preventDefault();
      const next = event as InstallEvent;
      if (store) store.install = next;
      setInstall(next);
    };
    const done = () => {
      if (store) {
        store.installed = true;
        store.install = null;
      }
      setInstalled(true);
      setInstall(null);
    };
    const update = (event: Event) => {
      const next = (event as CustomEvent<ServiceWorker>).detail;
      if (store) store.waiting = next;
      setWaiting(next);
    };
    window.addEventListener("beforeinstallprompt", prompt);
    window.addEventListener("appinstalled", done);
    window.addEventListener("kcalcue-update", update);
    if ("serviceWorker" in navigator)
      void navigator.serviceWorker.getRegistration().then((reg) => {
        if (reg?.waiting) {
          if (store) store.waiting = reg.waiting;
          setWaiting(reg.waiting);
        }
      });
    return () => {
      if (store?.onSync === syncFromStore) {
        store.onSync = null;
      }
      window.removeEventListener("beforeinstallprompt", prompt);
      window.removeEventListener("appinstalled", done);
      window.removeEventListener("kcalcue-update", update);
    };
  }, [stateRef]);
  function commitMessage(next: string) {
    if (stateRef?.current) {
      stateRef.current.message = next;
      stateRef.current.onSync?.();
    }
    setMessage(next);
  }
  function clearInstallPrompt() {
    if (stateRef?.current) {
      stateRef.current.install = null;
      stateRef.current.onSync?.();
    }
    setInstall(null);
  }
  async function update() {
    try {
      await beforeUpdate();
      if (waiting?.state === "activated") {
        location.reload();
        return;
      }
      window.dispatchEvent(new Event("kcalcue-update-requested"));
      waiting?.postMessage({ type: "ACTIVATE_UPDATE" });
      commitMessage("草稿已保留，正在更新…");
    } catch {
      commitMessage("草稿未能保存，請先儲存或放棄修改後再更新。");
    }
  }
  const showInstallCard =
    visible || (!dismissed && (install || ios) && !installed);
  const hasVisibleContent = Boolean(waiting || showInstallCard || message);

  return (
    <div
      className={asLandmark && hasVisibleContent ? "pwa-region" : undefined}
      role={asLandmark && hasVisibleContent ? "complementary" : undefined}
      aria-label={
        asLandmark && hasVisibleContent ? "應用程式安裝與更新" : undefined
      }
    >
      <LiveRegion politeness="polite" empty={!waiting}>
        {waiting && (
          <div className="journal-notice">
            有新版本可用
            <button
              className="button button-secondary"
              onClick={() => void update()}
            >
              保存草稿並更新
            </button>
          </div>
        )}
      </LiveRegion>
      {showInstallCard && (
        <section className="pwa-card journal-card">
          <h2>安裝 KcalCue</h2>
          {installed ? (
            <p>你正在使用已安裝的 KcalCue。</p>
          ) : install ? (
            <button
              className="button button-secondary"
              onClick={() => {
                void install
                  .prompt()
                  .then(() => install.userChoice)
                  .then(() => clearInstallPrompt())
                  .catch(() => commitMessage("請使用瀏覽器選單安裝。"));
              }}
            >
              加入主畫面
            </button>
          ) : ios ? (
            <p>
              在 Safari 開啟
              KcalCue，按「分享」→「加入主畫面」→「加入」。如選單有「以網頁 App
              開啟」，請保持開啟。
            </p>
          ) : (
            <p>
              使用瀏覽器選單中的「安裝應用程式」或「加入主畫面」。是否提供安裝取決於瀏覽器。
            </p>
          )}
          <p>首次連線開啟後，可離線查看已下載記錄。照片分析仍需要網絡。</p>
          {!visible && (
            <button
              className="button button-ghost"
              onClick={() => {
                localStorage.setItem("kcalcue-install-dismissed", "yes");
                setDismissed(true);
              }}
            >
              稍後再說
            </button>
          )}
        </section>
      )}
      <LiveRegion politeness="polite" empty={!message}>
        {message && <p className="journal-notice">{message}</p>}
      </LiveRegion>
    </div>
  );
}
