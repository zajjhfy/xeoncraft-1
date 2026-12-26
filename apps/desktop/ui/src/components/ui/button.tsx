import { clsx } from "clsx";
import type { ComponentProps } from "react";
import { twMerge } from "tailwind-merge";

export function Button({
  className, variant = "primary", type = "button", ...props
}: ComponentProps<"button"> & { variant?: "primary" | "ghost" }) {
  return (
    <button
      type={type}
      className={twMerge(clsx(
        "inline-flex min-h-10 cursor-pointer items-center justify-center gap-2 rounded-[var(--radius-control)] px-4 text-sm font-semibold transition-colors active:brightness-95 disabled:cursor-not-allowed disabled:opacity-55",
        variant === "primary"
          ? "bg-[var(--server-accent)] text-[var(--server-ink)] hover:brightness-110"
          : "border border-[var(--server-border)] bg-[var(--server-sidebar)] text-[var(--server-muted)] hover:bg-[var(--server-raised)] hover:text-[var(--server-text)]",
        className,
      ))}
      {...props}
    />
  );
}
