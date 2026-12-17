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

const firebaseMocks = vi.hoisted(() => ({
  cloudConfigured: vi.fn(() => true),
  hasEmailLink: vi.fn(() => false),
  sendEmailLink: vi.fn(),
  completeEmailLink: vi.fn(),
  googleLogin: vi.fn(),
}));

vi.mock("@/lib/firebase/client", () => firebaseMocks);

import { Account } from "./firebase-account";

beforeEach(() => {
  localStorage.clear();
  firebaseMocks.cloudConfigured.mockReset().mockReturnValue(true);
  firebaseMocks.hasEmailLink.mockReset().mockReturnValue(false);
  firebaseMocks.sendEmailLink.mockReset().mockResolvedValue(undefined);
  firebaseMocks.completeEmailLink.mockReset().mockResolvedValue(undefined);
  firebaseMocks.googleLogin.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
});

it("mounts persistent polite and assertive live regions while empty", () => {
  render(<Account onDone={vi.fn()} />);

  const status = screen.getByRole("status");
  const alert = screen.getByRole("alert");
  expect(status).toHaveAttribute("aria-live", "polite");
  expect(status).toHaveAttribute("aria-atomic", "true");
  expect(status).toHaveClass("sr-only");
  expect(status).toHaveTextContent("");

  expect(alert).toHaveAttribute("aria-live", "assertive");
  expect(alert).toHaveAttribute("aria-atomic", "true");
  expect(alert).toHaveClass("sr-only");
  expect(alert).toHaveTextContent("");
});

it("shows inline error, links aria-describedby, and focuses email on empty or malformed submit", () => {
  render(<Account onDone={vi.fn()} />);
  const emailInput = screen.getByLabelText("Email") as HTMLInputElement;
  const submitButton = screen.getByRole("button", { name: "寄出登入連結" });

  expect(emailInput.closest("form")).toHaveAttribute("novalidate");
  expect(emailInput).not.toHaveAttribute("aria-invalid");
  expect(emailInput).not.toHaveAttribute("aria-describedby");

  // Submit empty email
  fireEvent.click(submitButton);
  expect(emailInput).toHaveFocus();
  expect(emailInput).toHaveAttribute("aria-invalid", "true");
  const errorId = `${emailInput.id}-error`;
  expect(emailInput).toHaveAttribute("aria-describedby", errorId);
  expect(document.getElementById(errorId)).toHaveTextContent(
    "請輸入 Email 地址。"
  );
  expect(firebaseMocks.sendEmailLink).not.toHaveBeenCalled();

  // Type malformed email and blur
  fireEvent.change(emailInput, { target: { value: "not-an-email" } });
  fireEvent.blur(emailInput);
  expect(emailInput).toHaveAttribute("aria-invalid", "true");
  expect(document.getElementById(errorId)).toHaveTextContent(
    "請輸入有效的 Email 地址。"
  );

  // Submit malformed email keeps focus on input and does not submit
  fireEvent.click(submitButton);
  expect(emailInput).toHaveFocus();
  expect(firebaseMocks.sendEmailLink).not.toHaveBeenCalled();

  // Typing a valid email clears the inline error
  fireEvent.change(emailInput, { target: { value: "user@example.com" } });
  expect(emailInput).not.toHaveAttribute("aria-invalid");
  expect(emailInput).not.toHaveAttribute("aria-describedby");
  expect(document.getElementById(errorId)).toBeNull();
});

it("updates the persistent polite status node on email-link success and assertive alert node on failures", async () => {
  render(<Account onDone={vi.fn()} />);
  const statusNode = screen.getByRole("status");
  const alertNode = screen.getByRole("alert");
  const emailInput = screen.getByLabelText("Email");

  fireEvent.change(emailInput, { target: { value: "user@example.com" } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "寄出登入連結" }));
  });

  await waitFor(() =>
    expect(statusNode).toHaveTextContent(
      "已寄出登入連結，請查看收件箱及垃圾郵件"
    )
  );
  expect(screen.getByRole("status")).toBe(statusNode);
  expect(statusNode).not.toHaveClass("sr-only");
  expect(alertNode).toHaveTextContent("");
  expect(alertNode).toHaveClass("sr-only");

  // Google login failure announces in the persistent assertive alert region
  firebaseMocks.googleLogin.mockRejectedValueOnce(new Error("popup closed"));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "使用 Google 登入" }));
  });

  await waitFor(() => expect(alertNode).toHaveTextContent("Google 登入未完成"));
  expect(screen.getByRole("alert")).toBe(alertNode);
  expect(alertNode).not.toHaveClass("sr-only");
  expect(statusNode).toHaveTextContent("");
  expect(statusNode).toHaveClass("sr-only");
});

it("announces email-link send failures in the persistent assertive alert region", async () => {
  firebaseMocks.sendEmailLink.mockRejectedValueOnce(new Error("network"));
  render(<Account onDone={vi.fn()} />);
  const alertNode = screen.getByRole("alert");

  fireEvent.change(screen.getByLabelText("Email"), {
    target: { value: "user@example.com" },
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "寄出登入連結" }));
  });

  await waitFor(() =>
    expect(alertNode).toHaveTextContent(
      "未能寄出登入連結，請檢查 Email、網絡及稍後再試。"
    )
  );
  expect(screen.getByRole("alert")).toBe(alertNode);
  expect(alertNode).not.toHaveClass("sr-only");
});
