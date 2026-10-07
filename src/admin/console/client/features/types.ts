import type { ApiOptions } from "../core/api.ts";
import type { SessionView } from "../core/session.ts";
import type { WorkflowResult } from "../core/workflow.ts";
import type { ContextualEditorOptions } from "../ui/contextual-editor.ts";
import type { createDialogs } from "../ui/dialog.ts";

export interface FeatureContext {
  readonly request: (path: string, options?: ApiOptions) => Promise<unknown>;
  readonly session: SessionView;
  readonly dialogs: ReturnType<typeof createDialogs>;
  readonly isCurrent: () => boolean;
  readonly guard: () => void;
  readonly notify: (message: string) => void;
  /** Update a selection inside the current feature without remounting or scrolling. */
  readonly replaceSubviewHash?: (hash: string) => void;
  readonly navigate: (hash: string) => void;
  /** Shell feature pages receive this port; workflow contexts deliberately omit
   * it when constructing their frozen context, so editors cannot nest setup. */
  readonly openEditor?: (options: ContextualEditorOptions) => Promise<WorkflowResult>;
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
