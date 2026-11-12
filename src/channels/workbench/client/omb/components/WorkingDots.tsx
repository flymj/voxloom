// Adapted from OpenMausBot src/components/WorkingIndicator.tsx (WorkingDots) @acb1159, Apache-2.0. See omb/UPSTREAM.md.
// Duty-cycled: a spinner repaints every vsync, so these dots hold opacity steps.
import { cn } from "@/lib/cn";

export function WorkingDots({ size = 4, className }: { size?: number; className?: string }) {
  return (
    <span className={cn("flex items-center gap-1", className)} aria-hidden="true">
      {[0, 200, 400].map((delay) => (
        <span
          key={delay}
          className="animate-status-pulse rounded-full bg-current"
          style={{ width: size, height: size, animationDelay: `${delay}ms` }}
        />
      ))}
    </span>
  );
}
