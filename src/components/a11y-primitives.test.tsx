// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, it } from "vitest";
import {
  fieldErrorAria,
  fieldErrorId,
  FormFieldError,
} from "./form-field-error";
import { LiveRegion } from "./live-region";

afterEach(() => {
  cleanup();
});

describe("FormFieldError and fieldErrorAria", () => {
  it("builds deterministic error ids and merges aria-describedby tokens", () => {
    expect(fieldErrorId("email")).toBe("email-error");
    expect(fieldErrorAria("email", "")).toEqual({
      "aria-invalid": undefined,
      "aria-describedby": undefined,
    });
    expect(
      fieldErrorAria("email", "請輸入 Email 地址。", "email-help")
    ).toEqual({
      "aria-invalid": "true",
      "aria-describedby": "email-help email-error",
    });
    expect(
      fieldErrorAria("note", "超出字數", ["note-help", false, "note-count"])
    ).toEqual({
      "aria-invalid": "true",
      "aria-describedby": "note-help note-count note-error",
    });
  });

  it("renders nothing when empty and an alert with deterministic id when populated", () => {
    const { rerender } = render(
      <FormFieldError id={fieldErrorId("email")} message="" />
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    rerender(
      <FormFieldError
        id={fieldErrorId("email")}
        message="請輸入 Email 地址。"
        as="small"
        className="custom-error"
      />
    );
    const alert = screen.getByRole("alert");
    expect(alert.tagName).toBe("SMALL");
    expect(alert).toHaveAttribute("id", "email-error");
    expect(alert).toHaveClass("form-field-error", "custom-error");
    expect(alert).toHaveTextContent("請輸入 Email 地址。");
  });
});

describe("LiveRegion", () => {
  it("keeps polite live region mounted with sr-only while empty and updates in place", () => {
    const { rerender } = render(
      <LiveRegion politeness="polite">{""}</LiveRegion>
    );
    const node = screen.getByRole("status");
    expect(node).toHaveAttribute("aria-live", "polite");
    expect(node).toHaveAttribute("aria-atomic", "true");
    expect(node).toHaveClass("sr-only");
    expect(node).toHaveTextContent("");

    rerender(<LiveRegion politeness="polite">已儲存到本機</LiveRegion>);
    const updated = screen.getByRole("status");
    expect(updated).toBe(node);
    expect(updated).not.toHaveClass("sr-only");
    expect(updated).toHaveTextContent("已儲存到本機");
  });

  it("keeps assertive live region mounted and supports visuallyHidden announcements", () => {
    const { rerender } = render(
      <LiveRegion politeness="assertive" visuallyHidden>
        {""}
      </LiveRegion>
    );
    const node = screen.getByRole("alert");
    expect(node).toHaveAttribute("aria-live", "assertive");
    expect(node).toHaveAttribute("aria-atomic", "true");
    expect(node).toHaveClass("sr-only");

    rerender(
      <LiveRegion politeness="assertive" visuallyHidden>
        白飯：同步未完成
      </LiveRegion>
    );
    const updated = screen.getByRole("alert");
    expect(updated).toBe(node);
    expect(updated).toHaveClass("sr-only");
    expect(updated).toHaveTextContent("白飯：同步未完成");
  });
});
