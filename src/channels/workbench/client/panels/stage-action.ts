import type { ReactNode } from "react";

/** One control of the stage header: a button there, or a row of the "more" menu when the header is too narrow. */
export interface StageAction {
  key: string;
  label: string;
  icon: ReactNode;
  /** A switch that is on or off. */
  pressed?: boolean;
  /** Opens or closes a panel. */
  expanded?: boolean;
  disabled?: boolean;
  title?: string;
  onSelect: () => void;
}
