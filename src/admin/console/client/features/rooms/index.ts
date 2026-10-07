import type { FeatureContext, FeaturePage } from "../types.ts";
import { el, note } from "../../ui/dom.ts";

/** Placeholder until P4: no requests. */
export function createRoomsPage(_ctx: FeatureContext): FeaturePage {
  const node = el("section", "page"), header = el("header", "page-head"), panel = el("section", "panel");
  node.dataset.design = "v2";
  header.append(el("h1", "", "群接入"), note("尚未提供的收件箱：群里提到机器人但还没有分配 Agent 的会话，会在这里等你处理。"));
  panel.append(note("群接入将在 P4 提供；目前请在拥有该连接的帐号内分配 Agent。"));
  node.append(header, panel);
  return { node, isDirty: () => false, isBusy: () => false, refresh: async () => {}, beforeLeave: async () => true, dispose() { node.replaceChildren(); } };
}
