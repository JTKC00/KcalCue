import type { ButtonHTMLAttributes, ReactNode } from "react";

export type ActionTileProps = Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  "aria-label" | "children" | "type"
> & {
  icon: ReactNode;
  iconClassName: string;
  label: string;
  subtitle: string;
};

export function ActionTile({
  icon,
  iconClassName,
  label,
  subtitle,
  ...props
}: ActionTileProps) {
  return (
    <button type="button" {...props}>
      <span className={iconClassName} aria-hidden="true">
        {icon}
      </span>
      <span>
        <strong>{label}</strong>{" "}
        <small>{subtitle}</small>
      </span>
    </button>
  );
}
