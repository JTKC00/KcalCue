/** @vitest-environment jsdom */
import "../../test/setup";
import { useRef, useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useFocusHandoff } from "./use-focus-handoff";

function ToggleHarness() {
  const [open, setOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const { queueFocus } = useFocusHandoff();

  return (
    <div>
      {open ? (
        <>
          <input ref={inputRef} aria-label="Target input" />
          <button
            type="button"
            onClick={() => {
              queueFocus(triggerRef);
              setOpen(false);
            }}
          >
            Close
          </button>
        </>
      ) : (
        <button
          ref={triggerRef}
          type="button"
          onClick={() => {
            queueFocus(inputRef);
            setOpen(true);
          }}
        >
          Open
        </button>
      )}
    </div>
  );
}

function FallbackHarness({
  disableFirst = false,
  hideSecond = false,
}: {
  disableFirst?: boolean;
  hideSecond?: boolean;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const firstRef = useRef<HTMLButtonElement | null>(null);
  const { queueFocus } = useFocusHandoff({ rootRef });

  return (
    <div ref={rootRef}>
      <button
        type="button"
        onClick={() =>
          queueFocus([firstRef, "#second-target", "#third-target"])
        }
      >
        Trigger
      </button>
      <button ref={firstRef} type="button" disabled={disableFirst}>
        First
      </button>
      <button id="second-target" type="button" hidden={hideSecond}>
        Second
      </button>
      <button id="third-target" type="button">
        Third
      </button>
    </div>
  );
}

describe("useFocusHandoff", () => {
  it("transfers focus to a newly mounted ref target and back on unmount", () => {
    render(<ToggleHarness />);
    const openBtn = screen.getByRole("button", { name: "Open" });
    openBtn.focus();
    fireEvent.click(openBtn);

    const input = screen.getByRole("textbox", { name: "Target input" });
    expect(document.activeElement).toBe(input);

    const closeBtn = screen.getByRole("button", { name: "Close" });
    closeBtn.focus();
    fireEvent.click(closeBtn);

    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Open" })
    );
  });

  it("skips disabled and hidden candidates in an ordered fallback list", () => {
    render(<FallbackHarness disableFirst hideSecond />);
    fireEvent.click(screen.getByRole("button", { name: "Trigger" }));
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Third" })
    );
  });
});
