"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";

export type FocusHandoffTarget =
  string | RefObject<HTMLElement | null> | (() => HTMLElement | null);

export interface UseFocusHandoffOptions {
  rootRef?: RefObject<ParentNode | null>;
}

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

function isDisabledElement(element: HTMLElement): boolean {
  if (
    "disabled" in element &&
    Boolean((element as HTMLButtonElement).disabled)
  ) {
    return true;
  }
  return Boolean(element.closest("fieldset:disabled"));
}

function isFocusableTarget(
  element: HTMLElement | null
): element is HTMLElement {
  if (!element || !element.isConnected) return false;
  if (element.hidden || element.closest("[hidden]")) return false;
  if (isDisabledElement(element)) return false;
  return true;
}

function resolveTarget(
  target: FocusHandoffTarget,
  root: ParentNode | null
): HTMLElement | null {
  if (typeof target === "string") {
    return (root ?? document).querySelector<HTMLElement>(target);
  }
  if (typeof target === "function") {
    return target();
  }
  return target.current;
}

/**
 * Queues a focus target (or ordered fallback list of refs, selectors, or
 * resolvers) and transfers focus inside a layout effect after React commits
 * DOM updates, preventing keyboard focus from dropping to `document.body` when
 * the activating control unmounts (WCAG 2.2 SC 2.4.3 / Technique G59).
 */
export function useFocusHandoff(options?: UseFocusHandoffOptions) {
  const rootRef = options?.rootRef;
  const pendingTargetsRef = useRef<readonly FocusHandoffTarget[] | null>(null);
  const [requestVersion, setRequestVersion] = useState(0);

  const queueFocus = useCallback(
    (target: FocusHandoffTarget | readonly FocusHandoffTarget[]) => {
      pendingTargetsRef.current = Array.isArray(target) ? target : [target];
      setRequestVersion((version) => version + 1);
    },
    []
  );

  const cancelFocus = useCallback(() => {
    pendingTargetsRef.current = null;
  }, []);

  useIsomorphicLayoutEffect(() => {
    const targets = pendingTargetsRef.current;
    if (!targets) return;
    pendingTargetsRef.current = null;

    const root = rootRef?.current ?? null;
    for (const target of targets) {
      const element = resolveTarget(target, root);
      if (isFocusableTarget(element)) {
        element.focus();
        return;
      }
    }
  }, [requestVersion, rootRef]);

  return { queueFocus, cancelFocus };
}
