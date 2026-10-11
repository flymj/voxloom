import { expect, test } from "bun:test";
import { plugin, session, connected } from "./support/plugin-fixtures.ts";

// Load browser code at runtime, as other console tests do; its DOM types are
// checked by tsconfig.console.json, not by the server test compilation.
const client = import.meta.dir + "/../../src/admin/console/client";
// These test-facing return projections cover the fields asserted below.
const { parsePluginCatalog, parsePluginSession, authorizationLink }: {
  parsePluginCatalog(value: unknown): { display: { description: string }; configFields: { default?: string | boolean }[] }[];
  parsePluginSession(value: unknown, pluginId: string, sessionId?: string): { step: { kind: "browser_authorization" | "device_code" } | null };
  authorizationLink(value: unknown): string;
} = await import(client + "/features/personal-account/plugin-contract.ts");

test("catalog boundaries reject duplicates, extras, inconsistent identity and excessive arrays", () => {
  expect(parsePluginCatalog([])).toEqual([]); expect(parsePluginCatalog(Array.from({length: 256}, (_, i) => plugin("tool-" + i)))).toHaveLength(256);
  for (const rows of [[plugin(), plugin()], Array.from({length: 257}, (_, i) => plugin("tool-" + i)), [{...plugin(), root: "/secret"}], [{...plugin(), installation: {...plugin().installation, pluginId: "other"}}], [{...plugin(), account: connected("other")}], [{...plugin(), authKinds: ["device_code", "device_code"]}]]) expect(() => parsePluginCatalog(rows)).toThrow();
  const item = plugin(); item.configFields = Array.from({length: 65}, (_, i) => ({key: "key" + i, type: "text", label: "Field", required: false})); expect(() => parsePluginCatalog([item])).toThrow();
});
test("all configuration field boundaries use strict union validation", () => {
  const item = plugin(); const field = {key: "region", type: "select", label: "Region", required: false, options: [{value: "cn", label: "China"}], default: "cn"};
  for (const bad of [{...field, options: []}, {...field, options: [...field.options, ...field.options]}, {...field, default: "missing"}, {...field, secret: true}, {...field, options: Array.from({length: 257}, (_, i) => ({value: String(i), label: "Option"}))}, {...field, label: "x".repeat(4097)}, {...field, type: "secret"}]) { item.configFields = [bad]; expect(() => parsePluginCatalog([item])).toThrow(); }
  item.configFields = [field]; item.installation.config = {a: "x".repeat(4096), enabled: true}; expect(parsePluginCatalog([item])[0]?.configFields).toHaveLength(1);
});
test("auth parser rejects foreign sessions, invalid step IDs, unsafe links and private fields", () => {
  const item = session(); expect(parsePluginSession(item, "fourth").step?.kind).toBe("device_code");
  for (const url of ["http://example.com", "https://user:pass@example.com", "javascript:alert(1)", "https://example.com/\nsecret", "https://example.com/\\bad", "https://example.com/" + "x".repeat(8192)]) expect(() => authorizationLink(url)).toThrow();
  for (const bad of [{...item, pluginId: "other"}, {...item, privateRoot: "/secret"}, {...item, step: {...item.step, id: "fourth"}}, {...item, step: {...item.step, revision: 0}}, {...item, step: {...item.step, userCode: "x".repeat(257)}}, {...item, errorCode: "/secret"}]) expect(() => parsePluginSession(bad, "fourth")).toThrow();
  expect(() => parsePluginSession(item, "fourth", "bbbbbbbb-1111-4222-8333-444444444444")).toThrow();
});

test("ordinary catalog text preserves multiline content without identity filtering", () => {
  const item = plugin(), value = " first\nsecond\r\n\tthird ";
  item.display.name = value; item.display.description = value;
  item.configFields = [{type: "text", key: "notes", label: value, required: false, default: value}, {type: "select", key: "choice", label: value, required: false, options: [{value, label: value}], default: value}];
  item.installation.config = {notes: value, choice: value, empty: ""};
  expect(parsePluginCatalog([item])[0]).toEqual(item);
  item.display.description = "literal\u0000metadata";
  expect(parsePluginCatalog([item])[0]?.display.description).toBe("literal\u0000metadata");
  item.account = connected(); item.account.identity.displayName = "identity\nname";
  expect(() => parsePluginCatalog([item])).toThrow();
  const auth = session(); auth.step.userCode = "CODE\n123";
  expect(() => parsePluginSession(auth, "fourth")).toThrow();
});
test("ordinary text boundaries apply independently to metadata defaults select values and config", () => {
  const setters = [
    (item: any, value: unknown) => { item.display.name = value; },
    (item: any, value: unknown) => { item.display.description = value; },
    (item: any, value: unknown) => { item.configFields = [{type: "text", key: "notes", label: value, required: false}]; },
    (item: any, value: unknown) => { item.configFields = [{type: "text", key: "notes", label: "Notes", required: false, default: value}]; },
    (item: any, value: unknown) => { item.configFields = [{type: "select", key: "choice", label: "Choice", required: false, options: [{value, label: "Choice"}], default: value}]; },
    (item: any, value: unknown) => { item.configFields = [{type: "select", key: "choice", label: "Choice", required: false, options: [{value: "choice", label: value}]}]; },
    (item: any, value: unknown) => { item.installation.config = {notes: value}; },
  ];
  for (const set of setters) {
    const item = plugin(); set(item, "x".repeat(4095) + "\n"); expect(() => parsePluginCatalog([item])).not.toThrow();
    for (const bad of ["x".repeat(4097), 42, null]) { set(item, bad); expect(() => parsePluginCatalog([item])).toThrow(); }
  }
  const item = plugin(); item.configFields = [{type: "text", key: "notes", label: "Notes", required: false, default: ""}];
  expect(parsePluginCatalog([item])[0]?.configFields[0]?.default).toBe("");
  item.display.name = " \n\t"; expect(() => parsePluginCatalog([item])).toThrow();
});
