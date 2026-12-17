"use client";

export function fieldErrorId(fieldId: string): string {
  return `${fieldId}-error`;
}

export function fieldErrorAria(
  fieldId: string,
  error?: string | null,
  describedBy?: string | ReadonlyArray<string | undefined | null | false>
): {
  "aria-invalid"?: "true";
  "aria-describedby"?: string;
} {
  const hasError = Boolean(error && error.trim());
  const ids: string[] = [];

  if (typeof describedBy === "string") {
    for (const token of describedBy.split(/\s+/)) {
      if (token && !ids.includes(token)) ids.push(token);
    }
  } else if (Array.isArray(describedBy)) {
    for (const entry of describedBy) {
      if (!entry) continue;
      for (const token of entry.split(/\s+/)) {
        if (token && !ids.includes(token)) ids.push(token);
      }
    }
  }

  if (hasError) {
    const errorId = fieldErrorId(fieldId);
    if (!ids.includes(errorId)) ids.push(errorId);
  }

  return {
    "aria-invalid": hasError ? "true" : undefined,
    "aria-describedby": ids.length > 0 ? ids.join(" ") : undefined,
  };
}

export interface FormFieldErrorProps {
  id: string;
  message?: string | null;
  className?: string;
  as?: "p" | "span" | "small";
}

export function FormFieldError({
  id,
  message,
  className,
  as = "p",
}: FormFieldErrorProps) {
  if (!message || !message.trim()) return null;

  const Tag = as;
  const combinedClassName = className
    ? `form-field-error ${className}`
    : "form-field-error";

  return (
    <Tag id={id} role="alert" className={combinedClassName}>
      {message}
    </Tag>
  );
}
