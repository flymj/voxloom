import { el, note } from "../../ui/dom.ts";
import { emptyServiceProfile, type AgentServiceProfile } from "./model.ts";
import { publicCapabilitySummary } from "./capability.ts";

type PortraitNode = readonly [string, Record<string, string>, readonly PortraitNode[]];
function mascot(background: string, fur: string, accent: string, ears: "round" | "pointed"): readonly PortraitNode[] {
  return [
    ["rect", {width:"72",height:"72",rx:"16",fill:background}, []],
    ...(ears === "round" ? [
      ["circle", {cx:"19",cy:"21",r:"10",fill:accent}, []],
      ["circle", {cx:"53",cy:"21",r:"10",fill:accent}, []],
    ] : [
      ["path", {d:"M13 34 14 12 31 25M41 25 58 12 59 34",fill:fur}, []],
    ]) as PortraitNode[],
    ["ellipse", {cx:"36",cy:"39",rx:"26",ry:"24",fill:fur}, []],
    ["ellipse", {cx:"24",cy:"36",rx:"7",ry:"9",fill:accent}, []],
    ["ellipse", {cx:"48",cy:"36",rx:"7",ry:"9",fill:accent}, []],
    ["circle", {cx:"24",cy:"36",r:"2.5",fill:ears === "round" ? "#fff" : "#35484d"}, []],
    ["circle", {cx:"48",cy:"36",r:"2.5",fill:ears === "round" ? "#fff" : "#35484d"}, []],
    ["path", {d:"m32 47 4 4 4-4z",fill:"#35484d"}, []],
    ["path", {d:"M29 54q7 6 14 0",fill:"none",stroke:"#35484d","stroke-width":"2","stroke-linecap":"round"}, []],
  ];
}
// Approved prototype10 artwork, fixed locally; public copy cannot supply SVG or URLs.
const portraits: Record<AgentServiceProfile["portrait"], readonly PortraitNode[]> = {
  panda: mascot("#e3eeee", "#fff", "#35484d", "round"),
  fox: mascot("#f7eadc", "#d79257", "#fff3e6", "pointed"),
  cat: mascot("#eeeaf2", "#9583ad", "#f6eefb", "pointed"),
  robot: [
    ["rect", {width:"72",height:"72",rx:"16",fill:"#e3eeee"}, []],
    ["path", {d:"M36 12v8",stroke:"#4b797e","stroke-width":"3"}, []],
    ["circle", {cx:"36",cy:"11",r:"4",fill:"#d79257"}, []],
    ["rect", {x:"14",y:"22",width:"44",height:"38",rx:"12",fill:"#4b797e"}, []],
    ["circle", {cx:"26",cy:"37",r:"5",fill:"#fff"}, []],
    ["circle", {cx:"46",cy:"37",r:"5",fill:"#fff"}, []],
    ["path", {d:"M27 49h18",stroke:"#fff","stroke-width":"3","stroke-linecap":"round"}, []],
  ],
  "engineering": [
    ["rect",{"width":"72","height":"72","rx":"16","fill":"#e3eeee"},[]],
    ["path",{"d":"M10 74c1-15 10-24 26-24s25 9 26 24","fill":"#4b797e"},[]],
    ["path",{"d":"m28 50 8 10 8-10","fill":"#f7faf9"},[]],
    ["path",{"d":"M30 42h12v13c-3 5-9 5-12 0","fill":"#e5b69b"},[]],
    ["ellipse",{"cx":"22","cy":"33","rx":"4","ry":"5","fill":"#efc8ac"},[]],
    ["ellipse",{"cx":"50","cy":"33","rx":"4","ry":"5","fill":"#efc8ac"},[]],
    ["path",{"d":"M22 23c0-12 28-12 28 0v12c0 10-6 17-14 17s-14-7-14-17z","fill":"#f2cfb5"},[]],
    ["path",{"d":"M21 32c-2-5-3-15 2-19 3-3 7-4 13-4 10 0 16 5 16 13l-2 10-3-11c-6 2-14 0-19-3l-4 5-1 9z","fill":"#35484d"},[]],
    ["path",{"d":"M24 16c4-6 11-7 19-4","fill":"none","stroke":"#597077","stroke-width":"2","stroke-linecap":"round"},[]],
    ["g",{"fill":"none","stroke":"#385057","stroke-width":"1.7"},[["rect",{"x":"23","y":"28","width":"11","height":"9","rx":"3"},[]],["rect",{"x":"38","y":"28","width":"11","height":"9","rx":"3"},[]],["path",{"d":"M34 31h4M20 30l3 1M49 31l3-1"},[]]]],
    ["circle",{"cx":"29","cy":"32","r":"1.3","fill":"#33474d"},[]],
    ["circle",{"cx":"43","cy":"32","r":"1.3","fill":"#33474d"},[]],
    ["path",{"d":"m36 34-1 5h3M31 43q5 4 10-1","fill":"none","stroke":"#ad7764","stroke-width":"1.4","stroke-linecap":"round"},[]],
    ["path",{"d":"M20 68h9M48 60v12","stroke":"#7c999a","stroke-width":"1.4"},[]],
    ["path",{"d":"M51 57v6","stroke":"#e5ede9","stroke-width":"2"},[]]
  ],
  "project": [
    ["rect",{"width":"72","height":"72","rx":"16","fill":"#eeeaf2"},[]],
    ["path",{"d":"M15 49V26c0-14 8-19 21-19s22 6 22 20v26l-13 8-21-2z","fill":"#514652"},[]],
    ["path",{"d":"M9 74c1-15 12-23 27-23s25 8 27 23","fill":"#847993"},[]],
    ["path",{"d":"m27 51 9 11 9-11","fill":"#f7f5f8"},[]],
    ["path",{"d":"M30 42h12v13c-3 5-9 5-12 0","fill":"#dcae99"},[]],
    ["ellipse",{"cx":"23","cy":"33","rx":"4","ry":"5","fill":"#efc2ac"},[]],
    ["ellipse",{"cx":"49","cy":"33","rx":"4","ry":"5","fill":"#efc2ac"},[]],
    ["path",{"d":"M23 23c2-10 24-10 26 0v13c0 9-6 16-13 16s-13-7-13-16z","fill":"#f2ccb5"},[]],
    ["path",{"d":"M20 30c0-14 6-19 16-19 10 0 16 5 16 17-7-1-13-7-16-11-4 7-8 10-16 13","fill":"#514652"},[]],
    ["path",{"d":"M23 23q3-10 12-10","stroke":"#817080","stroke-width":"2","fill":"none","stroke-linecap":"round"},[]],
    ["path",{"d":"M27 29h5M40 29h5","stroke":"#66525b","stroke-width":"1.5","stroke-linecap":"round"},[]],
    ["circle",{"cx":"30","cy":"33","r":"1.4","fill":"#433f49"},[]],
    ["circle",{"cx":"42","cy":"33","r":"1.4","fill":"#433f49"},[]],
    ["path",{"d":"m36 35-1 4h2M31 43q5 4 10 0","fill":"none","stroke":"#ad7464","stroke-width":"1.5","stroke-linecap":"round"},[]],
    ["circle",{"cx":"22","cy":"39","r":"2","fill":"#d5ae66"},[]],
    ["circle",{"cx":"50","cy":"39","r":"2","fill":"#d5ae66"},[]],
    ["path",{"d":"m24 60 12 6 12-6","fill":"none","stroke":"#a39bad","stroke-width":"1.5"},[]],
    ["circle",{"cx":"36","cy":"68","r":"1.3","fill":"#e6e0e9"},[]]
  ],
  "research": [
    ["rect",{"width":"72","height":"72","rx":"16","fill":"#edf0e7"},[]],
    ["path",{"d":"M9 74c1-15 11-23 27-23s26 8 27 23","fill":"#7c876c"},[]],
    ["path",{"d":"m28 51 8 10 8-10","fill":"#f8f8f0"},[]],
    ["path",{"d":"M30 42h12v13c-3 5-9 5-12 0","fill":"#dab697"},[]],
    ["ellipse",{"cx":"22","cy":"33","rx":"4","ry":"5","fill":"#eacaad"},[]],
    ["ellipse",{"cx":"50","cy":"33","rx":"4","ry":"5","fill":"#eacaad"},[]],
    ["path",{"d":"M22 23c0-12 28-12 28 0v13c0 9-6 16-14 16s-14-7-14-16z","fill":"#efd1b4"},[]],
    ["path",{"d":"M21 31c-4-7-2-15 3-18 0-5 8-7 13-4 6-4 14 1 13 6 7 4 6 11 1 18l-3-10c-7 2-14 1-20-4l-4 7-1 5","fill":"#596052"},[]],
    ["path",{"d":"M26 15q4-4 8-2M38 12q5-2 8 3","fill":"none","stroke":"#7c836e","stroke-width":"2.1","stroke-linecap":"round"},[]],
    ["g",{"fill":"none","stroke":"#626a55","stroke-width":"1.5"},[["circle",{"cx":"28.5","cy":"32","r":"6"},[]],["circle",{"cx":"43.5","cy":"32","r":"6"},[]],["path",{"d":"M34.5 31h3M20 30l3 1M49 31l3-1"},[]]]],
    ["circle",{"cx":"29","cy":"32","r":"1.3","fill":"#414a40"},[]],
    ["circle",{"cx":"43","cy":"32","r":"1.3","fill":"#414a40"},[]],
    ["path",{"d":"m36 35-1 4h2M32 44q4 2 8-1","fill":"none","stroke":"#a77c60","stroke-width":"1.4","stroke-linecap":"round"},[]],
    ["path",{"d":"M24 58v14M48 58v14","stroke":"#a2aa92","stroke-width":"1.4"},[]],
    ["path",{"d":"M30 68h12","stroke":"#cbd1bd","stroke-width":"1.6"},[]]
  ]
} as const;
export function servicePortrait(preset: AgentServiceProfile["portrait"]): HTMLSpanElement {
  const wrap = el("span", "agent-portrait"); wrap.setAttribute("data-portrait", preset); wrap.setAttribute("aria-hidden", "true");
  const ns = "http://www.w3.org/2000/svg", svg = document.createElementNS(ns, "svg"); svg.setAttribute("viewBox", "0 0 72 72");
  const append = (parent: SVGElement, nodes: readonly PortraitNode[]) => {
    for (const [tag, attrs, children] of nodes) {
      const node = document.createElementNS(ns, tag);
      for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
      append(node, children); parent.append(node);
    }
  };
  append(svg, portraits[preset]); wrap.append(svg); return wrap;
}
export function serviceProfileSummary(value: AgentServiceProfile | undefined): HTMLDivElement {
  const profile = value ?? emptyServiceProfile(), node = el("div", "service-profile-summary");
  node.append(servicePortrait(profile.portrait));
  // The capability text (intro, else tagline, else specialty) leads, exactly as members, teams and the A2A card read it; the other fields follow without repeating it.
  const lead = publicCapabilitySummary(profile);
  if (profile.specialty) node.append(el("h3", "", profile.specialty));
  if (lead && lead !== profile.specialty) node.append(note(lead, "hint capability-summary"));
  if (profile.tagline && profile.tagline !== lead) node.append(note(profile.tagline));
  if (profile.example) node.append(el("h3", "", "试试这样问"), note(profile.example));
  return node;
}
