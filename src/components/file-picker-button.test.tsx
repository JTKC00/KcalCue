/** @vitest-environment jsdom */

import "../test/setup";
import { createRef } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { FilePickerButton } from "./file-picker-button";

describe("FilePickerButton", () => {
  it("exposes a native button that triggers its hidden file input on click, Enter, and Space", async () => {
    const user = userEvent.setup();
    const onFileSelected = vi.fn();

    render(
      <FilePickerButton accept="image/*" onFileSelected={onFileSelected}>
        附設餐點縮圖
      </FilePickerButton>
    );

    const button = screen.getByRole("button", { name: "附設餐點縮圖" });
    expect(button.tagName).toBe("BUTTON");
    expect(button).toHaveAttribute("type", "button");

    const input =
      document.querySelector<HTMLInputElement>('input[type="file"]');
    expect(input).not.toBeNull();
    expect(input).toHaveAttribute("hidden");
    expect(input).toHaveAttribute("accept", "image/*");

    const clickSpy = vi.spyOn(input!, "click");

    await user.click(button);
    expect(clickSpy).toHaveBeenCalledTimes(1);

    button.focus();
    await user.keyboard("{Enter}");
    expect(clickSpy).toHaveBeenCalledTimes(2);

    await user.keyboard(" ");
    expect(clickSpy).toHaveBeenCalledTimes(3);
  });

  it("delivers selected files and resets input value so re-selecting the same file works", () => {
    const onFileSelected = vi.fn();
    render(
      <FilePickerButton accept="image/*" onFileSelected={onFileSelected}>
        更換餐點附圖
      </FilePickerButton>
    );

    const input =
      document.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File(["img"], "meal.jpg", { type: "image/jpeg" });

    fireEvent.change(input, { target: { files: [file] } });
    expect(onFileSelected).toHaveBeenCalledWith(file);
    expect(input.value).toBe("");
  });

  it("prevents activation when disabled", async () => {
    const user = userEvent.setup();
    const onFileSelected = vi.fn();

    render(
      <FilePickerButton
        accept="image/*"
        disabled
        onFileSelected={onFileSelected}
      >
        附設餐點縮圖
      </FilePickerButton>
    );

    const button = screen.getByRole("button", { name: "附設餐點縮圖" });
    const input =
      document.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(button).toBeDisabled();
    expect(input).toBeDisabled();

    const clickSpy = vi.spyOn(input, "click");
    await user.click(button);
    expect(clickSpy).not.toHaveBeenCalled();
  });

  it("supports triggering a shared external inputRef without rendering a duplicate input", async () => {
    const user = userEvent.setup();
    const externalRef = createRef<HTMLInputElement>();

    render(
      <div>
        <input ref={externalRef} hidden type="file" accept="image/*" />
        <FilePickerButton inputRef={externalRef}>重拍</FilePickerButton>
      </div>
    );

    expect(document.querySelectorAll('input[type="file"]')).toHaveLength(1);
    const clickSpy = vi.spyOn(externalRef.current!, "click");

    await user.click(screen.getByRole("button", { name: "重拍" }));
    expect(clickSpy).toHaveBeenCalledTimes(1);
  });
});
