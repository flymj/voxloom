// Adapted from OpenMausBot src/components/Avatar.tsx (InitialsAvatar) @acb1159, Apache-2.0. See omb/UPSTREAM.md.
import type { CSSProperties, ReactNode } from "react";
import { cn } from "@/lib/cn";

export function InitialsAvatar({
  initials,
  size = 32,
  fallback,
  fontSize,
  className,
  style,
}: {
  initials: string;
  size?: number;
  className?: string;
  /** drawn instead of the initials */
  fallback?: ReactNode;
  fontSize?: number;
  /** extra colours for callers that tint the disc */
  style?: CSSProperties;
}) {
  return (
    <div
      aria-hidden="true"
      className={cn("flex shrink-0 items-center justify-center rounded-full bg-raised text-ink-secondary font-medium", className)}
      style={{ width: size, height: size, fontSize: fontSize ?? size * 0.38, ...style }}
    >
      {fallback ?? initials}
    </div>
  );
}
