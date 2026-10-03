import { workspaceRoutes, type WorkspaceRoot } from "../core/routes.ts";
import { button, el } from "./dom.ts";

/** Presentation only: the shell still owns navigation and the child's leave guard. */
export function createWorkspaceNavigation(root: WorkspaceRoot, view: string | null, navigate: (hash: string) => void): HTMLElement {
  const group = workspaceRoutes[root], nav = el("nav", "table-toolbar");
  nav.setAttribute("aria-label", group.label + "视图");
  nav.setAttribute("style", "flex-wrap: wrap");
  for (const child of group.views) {
    const selected = child.view === view;
    const control = button(child.label, () => navigate(`#${root}/${child.view}`), selected ? "button primary" : "button");
    control.setAttribute("aria-current", selected ? "page" : "false");
    nav.append(control);
  }
  return nav;
}
