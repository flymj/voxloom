// Adapted from OpenMausBot src/components/ComposerMenuRow.tsx @acb1159, Apache-2.0. See omb/UPSTREAM.md.
import type { ButtonHTMLAttributes, ReactNode } from "react";

import { cn } from "@/lib/cn";

export function ComposerMenuRow({
  icon,
  name,
  kind,
  caption,
  selected = false,
  className,
  type = "button",
  ...rest
}: {
  icon: ReactNode;
  name: string;
  kind: string;
  /** A quiet line under the name. */
  caption?: string;
  selected?: boolean;
} & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type={type}
      {...rest}
      className={cn("flex w-full items-center gap-2.5 px-3 py-2 text-start", selected && "bg-raised-hover", className)}
    >
      <span className="shrink-0">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[14px] font-medium text-ink">{name}</span>
        {caption ? <span data-menu-caption="" className="block truncate text-[12px] leading-4 text-ink-secondary">{caption}</span> : null}
      </span>
      <span className="shrink-0 text-end text-xs text-ink-secondary">{kind}</span>
    </button>
  );
}
