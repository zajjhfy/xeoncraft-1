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
        "inline-flex min-h-10 items-center justify-center gap-2 rounded-lg px-4 text-sm font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-55",
        variant === "primary"
          ? "bg-[#f3be75] text-[#171411] hover:bg-[#ffce90]"
          : "border border-[#343941] bg-[#1d2025] text-[#e7e9ed] hover:bg-[#272b32]",
        className,
      ))}
      {...props}
    />
  );
}
