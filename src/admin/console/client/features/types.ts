import type { ApiOptions } from "../core/api.ts";
import type { SessionView } from "../core/session.ts";
import type { createDialogs } from "../ui/dialog.ts";

export interface FeatureContext {
  readonly request: (path: string, options?: ApiOptions) => Promise<unknown>;
  readonly session: SessionView;
  readonly dialogs: ReturnType<typeof createDialogs>;
  readonly isCurrent: () => boolean;
  readonly guard: () => void;
  readonly notify: (message: string) => void;
  readonly navigate: (hash: string) => void;
}

export interface FeaturePage {
  readonly node: HTMLElement;
  readonly isDirty: () => boolean;
  readonly isBusy: () => boolean;
  /** Resolve true when the page holds no draft it can protect, INCLUDING when
   * it is no longer the current page: refusing from a dead page strands
   * navigation and logout with no recovery. Resolve false only while the page
   * is live and holds in-flight work or an unconfirmed draft. */
  readonly beforeLeave: () => Promise<boolean>;
  readonly refresh: () => Promise<void>;
  readonly dispose: () => void;
}
