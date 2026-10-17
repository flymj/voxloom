import { operatorRoutes, workspaceRoutes, type OperatorRoot, type WorkspaceRoot } from "../core/routes.ts";
import { button, el } from "./dom.ts";
import { pageEnabled } from "../core/features.ts";

/** One tab row (spec §2: at most 6 tabs). Presentation only: the shell owns navigation and the child's leave guard. */
export function createTabRow(label: string, tabs: ReadonlyArray<{ hash: string; label: string; selected: boolean }>, navigate: (hash: string) => void): HTMLElement {
  const nav = el("nav", "table-toolbar");
  nav.setAttribute("aria-label", label);
  nav.setAttribute("style", "flex-wrap: wrap");
  for (const tab of tabs) {
    const control = button(tab.label, () => navigate(tab.hash), tab.selected ? "button primary" : "button");
    control.setAttribute("aria-current", tab.selected ? "page" : "false");
    nav.append(control);
  }
  return nav;
}
/** Tabs of the Agents group: the Agent list/editor and 协作团队. */
export const agentTabs = (active: "agents" | "teams") => [{ hash: "#agents", label: "助手", selected: active === "agents" }, { hash: "#teams", label: "协作团队", selected: active === "teams" }];

export function createWorkspaceNavigation(root: WorkspaceRoot | OperatorRoot, view: string | null, navigate: (hash: string) => void): HTMLElement {
  const group: { label: string; views: ReadonlyArray<{ view: string; key: string; label: string; hidden?: boolean }> } = root in operatorRoutes ? operatorRoutes[root as OperatorRoot] : workspaceRoutes[root as WorkspaceRoot];
  return createTabRow(group.label + "视图", group.views.filter(child => !child.hidden && pageEnabled(child.key)).map(child => ({ hash: `#${root}/${child.view}`, label: child.label, selected: child.view === view })), navigate);
}
