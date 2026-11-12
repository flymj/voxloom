// Adapted from OpenMausBot src/components/room-panel/RoomPanel.tsx (field) and bot-panel/rows.tsx (buttons, section label) @acb1159, Apache-2.0. See omb/UPSTREAM.md.
import type { ReactNode } from "react";

export const FIELD = "w-full rounded-lg border border-hairline bg-inset px-2.5 py-2 text-[13px] leading-relaxed text-ink outline-none placeholder:text-ink-tertiary focus:border-accent-border disabled:cursor-not-allowed disabled:opacity-60";

export const BUTTON = "ui-button";
export const BUTTON_PRIMARY = "ui-button ui-button-primary";
export const BUTTON_DANGER = "ui-button text-danger";

/** A field with its caption above it. */
export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-[13px] font-semibold text-ink-secondary">{label}</span>
      {children}
    </label>
  );
}

/** A captioned block of a form, such as a list of rows. */
export function Section({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-1">
      <h3 className="text-[13px] font-semibold text-ink-secondary">{label}</h3>
      {children}
    </section>
  );
}

/** A paragraph of explanation under a field or section. */
export function Hint({ children, tone = "muted", live = false }: { children: ReactNode; tone?: "muted" | "danger"; live?: boolean }) {
  return (
    <p {...(live ? { role: "status" } : {})} className={tone === "danger" ? "text-[12px] leading-relaxed text-danger" : "text-[12px] leading-relaxed text-ink-secondary"}>{children}</p>
  );
}
