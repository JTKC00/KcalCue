"use client";

import {
  useRef,
  type InputHTMLAttributes,
  type ReactNode,
  type RefObject,
} from "react";

type FilePickerButtonBaseProps = {
  className?: string;
  disabled?: boolean;
  buttonRef?: RefObject<HTMLButtonElement | null>;
  children: ReactNode;
};

type SelfContainedFilePickerButtonProps = FilePickerButtonBaseProps & {
  inputRef?: undefined;
  accept?: string;
  capture?: InputHTMLAttributes<HTMLInputElement>["capture"];
  onFileSelected: (file: File) => void;
};

type SharedInputFilePickerButtonProps = FilePickerButtonBaseProps & {
  inputRef: RefObject<HTMLInputElement | null>;
  accept?: undefined;
  capture?: undefined;
  onFileSelected?: undefined;
};

export type FilePickerButtonProps =
  SelfContainedFilePickerButtonProps | SharedInputFilePickerButtonProps;

export function FilePickerButton({
  accept,
  capture,
  className = "button button-secondary",
  disabled = false,
  buttonRef,
  inputRef,
  onFileSelected,
  children,
}: FilePickerButtonProps) {
  const internalInputRef = useRef<HTMLInputElement>(null);
  const targetInputRef = inputRef ?? internalInputRef;

  const handleClick = () => {
    if (disabled) return;
    targetInputRef.current?.click();
  };

  return (
    <>
      {!inputRef && (
        <input
          ref={internalInputRef}
          hidden
          type="file"
          accept={accept}
          capture={capture}
          disabled={disabled}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (file) onFileSelected(file);
          }}
        />
      )}
      <button
        ref={buttonRef}
        className={className}
        type="button"
        disabled={disabled}
        onClick={handleClick}
      >
        {children}
      </button>
    </>
  );
}
