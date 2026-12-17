"use client";

import type { ReactNode } from "react";

export type LiveRegionPoliteness = "polite" | "assertive";

export interface LiveRegionProps {
  politeness: LiveRegionPoliteness;
  atomic?: boolean;
  visuallyHidden?: boolean;
  empty?: boolean;
  as?: "div" | "p" | "span";
  className?: string;
  id?: string;
  children?: ReactNode;
}

function isEmptyChildren(children: ReactNode): boolean {
  if (children == null || typeof children === "boolean") return true;
  if (typeof children === "string") return children.trim() === "";
  if (Array.isArray(children)) return children.every(isEmptyChildren);
  return false;
}

export function LiveRegion({
  politeness,
  atomic = true,
  visuallyHidden = false,
  empty,
  as = "div",
  className,
  id,
  children,
}: LiveRegionProps) {
  const Tag = as;
  const role = politeness === "assertive" ? "alert" : "status";
  const isEmpty = empty ?? isEmptyChildren(children);
  const resolvedClassName =
    visuallyHidden || isEmpty
      ? className
        ? `${className} sr-only`
        : "sr-only"
      : className;

  return (
    <Tag
      id={id}
      role={role}
      aria-live={politeness}
      aria-atomic={atomic}
      className={resolvedClassName}
    >
      {children}
    </Tag>
  );
}
